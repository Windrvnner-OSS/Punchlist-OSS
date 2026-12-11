import { waitForStep } from '../deadlines';
import { callHosted } from './hostedCatalogCall';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { ulidIds } from '../../src/adapters/runtime';
import { type CatalogRequest } from '../../src/app/dispatchCatalog';
import { composeBackend, type Backend } from '../../src/backend/compose';
import { Operation, Question, Tombstone, wordingHash } from '../../src/domain/model';
import { fail, ok, resultValue } from '../../src/domain/result';
import { startHost, type RunningHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import type { Transaction } from '../../src/ports';
import { exchange, seedPortfolioConflicts } from '../fixtures/portfolioConflicts';
import { noCatalogEffects, withCatalogHost } from './dispatchCatalogFixture';
import { base, fixture, processTimeout, seed } from './hostLifecycleHarness';

type Fixture = ReturnType<typeof fixture>;
type Target = Awaited<ReturnType<typeof seed>>;
const at = new Date(base).toISOString();
const edit = (target: Target) => ({ name: 'EditQuestionField', input: target });

function startPeer(options: Fixture, label: string) {
  return composeBackend({ ...options.backendOptions(options.folder), label, user: () => label });
}

const readQuestion = async (backend: Backend, id: string) =>
  resultValue(await backend.repo.get('question', id))!;

async function seedScale(options: Fixture) {
  const target = await seed(options);
  const other = fixture();
  const office = composeBackend(options.backendOptions(options.folder));
  const home = startPeer(other, 'Home');
  try {
    const { last, lastFinding } = await seedPortfolioConflicts(
      office, home, options.folder, other.folder, target.dealId, target.questionId, at,
    );
    const questions = resultValue(await office.repo.list('question', target.dealId));
    const findings = resultValue(await office.repo.list('finding', target.dealId));
    return { target, last, lastFinding, questions, findings };
  } finally {
    await Promise.all([office.close(), home.close()]);
    other.clean();
  }
}

test('catalog reports 101 sets of guarded alternatives in a full portfolio', async () => {
  let portfolio!: Awaited<ReturnType<typeof seedScale>>;
  await withCatalogHost(async (host) => {
    const { questions, findings, target, last, lastFinding } = portfolio;
    expect(questions).toHaveLength(2376);
    expect(findings).toHaveLength(120);
    const conflicts = questions.filter((row) => row.conflict?.length === 2);
    expect(conflicts).toHaveLength(101);
    const { store, backend } = host.active()!;
    await store.loadDeal(target.dealId);
    await noCatalogEffects(host, async (store) => {
      for (const { id, conflict } of conflicts) {
        const result = await callHosted(store, edit({ ...target, questionId: id }));
        expect(result, id).toStrictEqual({
          ok: false,
          error: {
            kind: 'rejected', versions: true, message: expect.any(String),
            versionConflict: { recordId: id, versions: conflict },
          },
        });
      }
    });
    expect(resultValue(await backend.repo.list('question', target.dealId))).toStrictEqual(questions);
    expect(store.get().questions[last.id].text).toBe(last.text);
    expect(store.get().findings[lastFinding.id].sources.at(-1)).toEqual(expect.objectContaining({
      doc: 'Portfolio review.pdf', loc: 'p. 120', docId: 'portfolio-review',
    }));
    const control = await host.accept(({ store }) =>
      callHosted(store, edit({ ...target, questionId: last.id })));
    expect(control).toMatchObject({ ok: true, value: { kind: 'command', opId: expect.any(String) } });
    expect((await readQuestion(backend, last.id)).envelope.data).toMatchObject({ text: target.value });
  }, async (options) => { portfolio = await seedScale(options); });
}, processTimeout);

async function peerChange(backend: Backend, target: Target, label: string, remove = false) {
  const { dealId, questionId: id } = target;
  const row = await readQuestion(backend, id);
  const question = Question.parse(row.envelope.data);
  const audit: Transaction['audit'] = [{
    recordId: id, dealId, kind: remove ? 'deleted' : 'edited', at, actor: label, opId: ulidIds.next('op'),
  }];
  if (remove) {
    const snapshot = { ...question, rev: row.rev };
    const note = Tombstone.parse({ id, kind: 'question', dealId, at, actor: label, snapshot });
    resultValue(await backend.repo.transaction({
      writes: [{ kind: 'tombstone', id, expectedRev: null, data: note }],
      deletes: [{ kind: 'question', id, expectedRev: row.rev }],
      index: { dealId, remove: [{ kind: 'question', id }], add: [{ kind: 'tombstone', id }] },
      audit,
    }));
    return;
  }
  const draft = { status: 'found', opId: ulidIds.next('op'), forWording: wordingHash(label) };
  const data = { ...question, text: label, draft };
  resultValue(await backend.repo.transaction({
    writes: [{ kind: 'question', id, expectedRev: row.rev, data }], audit,
  }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type JournalFault = 'missing receipt' | 'refused settlement';

function journalWrite(tx: Transaction, state: Operation['state']) {
  return tx.writes.find((write) => write.kind === 'op' && (write.data as Operation).state === state);
}

function targetsQuestion(tx: Transaction, questionId: string) {
  const matches = ({ kind, id }: { kind: string; id: string }) => kind === 'question' && id === questionId;
  return tx.writes.some(matches) || tx.deletes?.some(matches);
}

function armTarget({ questionId }: Target, fault?: JournalFault) {
  let pendingId: string | null = null;
  const gated = deferred<string | null>();
  const release = deferred<void>();
  return {
    gated: gated.promise,
    release: release.resolve,
    services(backend: Backend) {
      const forward = backend.repo.transaction.bind(backend.repo);
      vi.spyOn(backend.repo, 'transaction').mockImplementation(async (tx) => {
        const receipt = journalWrite(tx, 'pending');
        // Inject journal faults without changing the target transaction or its guard (#1739).
        if (receipt && fault === 'missing receipt') return ok({ [receipt.id]: 1 });
        if (fault === 'refused settlement' && journalWrite(tx, 'failed')) {
          return fail({ kind: 'failed', message: 'Journal settlement refused' });
        }
        if (targetsQuestion(tx, questionId)) {
          gated.resolve(pendingId);
          await release.promise;
        }
        const result = await forward(tx);
        if (receipt && result.ok) pendingId = receipt.id;
        return result;
      });
      return hostServices(backend);
    },
  };
}

type Mode = 'revision' | 'planning' | 'commit' | 'keep live' | 'keep deleted';

function requestFor(target: Target, mode: Mode, row: Awaited<ReturnType<typeof readQuestion>>, deleting: boolean) {
  const { dealId, questionId } = target;
  if (mode === 'keep live' || mode === 'keep deleted') {
    const keep = row.conflict!.find((version) => Boolean(version.deleted) === (mode === 'keep deleted'))!.id;
    return { name: 'ResolveConflict', input: { dealId, recordId: questionId, keep } };
  }
  return deleting ? { name: 'DeleteQuestion', input: { dealId, questionId } } : edit(target);
}

function sharedChanges(folder: string) {
  return readdirSync(folder).filter((name) => name.startsWith('changes-')).sort()
    .map((name) => [name, readFileSync(path.join(folder, name))] as const);
}

async function expectPending(host: RunningHost, gate: ReturnType<typeof armTarget>, request: CatalogRequest) {
  const { repo } = host.active()!.backend;
  const admission = host.accept(({ store }) => callHosted(store, request, { kind: 'approve' }));
  try {
    const opId = await waitForStep(Promise.race([
      gate.gated,
      admission.then((result) => { throw new Error(`Settled before target gate: ${JSON.stringify(result)}`); }),
    ]), 'admission to reach its target gate');
    // Report a missing receipt at the target gate so cleanup can release and drain admission (#1739).
    if (!opId) throw new Error('Target reached the gate without a pending receipt');
    const operation = resultValue(await repo.get('op', opId));
    expect(operation?.envelope.data).toMatchObject({ id: opId, state: 'pending', command: request.name });
    return { admission, opId };
  } catch (error) {
    gate.release();
    await admission;
    throw error;
  }
}

test('catalog race harness releases admission when the pending receipt is missing', async () => {
  let target!: Target;
  let gate!: ReturnType<typeof armTarget>;
  await withCatalogHost(async (host) => {
    await host.active()!.store.loadDeal(target.dealId);
    const pending = expectPending(host, gate, edit(target));
    try {
      expect(await waitForStep(gate.gated, 'the target gate without a pending receipt')).toBeNull();
      await expect(pending).rejects.toThrow('Target reached the gate without a pending receipt');
    } finally {
      gate.release();
    }
  }, async (options) => {
    target = await seed(options);
    gate = armTarget(target, 'missing receipt');
  }, (backend) => gate.services(backend));
}, processTimeout);

function expectSettled(host: RunningHost, opId: string, request: CatalogRequest) {
  const { backend, store } = host.active()!;
  return backend.repo.get('op', opId).then((result) => {
    const operation = resultValue(result)?.envelope.data;
    expect(operation).toMatchObject({ id: opId, state: 'failed', command: request.name });
    expect(operation).not.toHaveProperty('inverse');
    expect(store.get().ui.toasts.every((toast) => toast.action?.opId !== opId)).toBe(true);
  });
}

async function inspectPeerChanges(folder: string, id: string) {
  const options = fixture();
  exchange(folder, options.folder);
  const reader = startPeer(options, 'Durable reader');
  try {
    const row = await readQuestion(reader, id);
    const audit = resultValue(await reader.repo.audit(id));
    return { row, audit };
  } finally {
    await reader.close();
    options.clean();
  }
}

async function expectPlanning(host: RunningHost, target: Target, deleting: boolean) {
  const { backend } = host.active()!;
  const { questionId } = target;
  const before = await readQuestion(backend, questionId);
  const request = requestFor(target, 'planning', before, deleting);
  const check = async () => {
    const row = await readQuestion(backend, questionId);
    await noCatalogEffects(host, async (store) => {
      expectAlternatives(await callHosted(store, request, { kind: 'approve' }), target, row, false);
      expectDeletionSnapshot(row);
    }, questionId);
  };
  await check();
  const resolve = requestFor(target, 'keep live', before, false);
  const result = resultValue(await host.accept(({ store }) => callHosted(store, resolve, { kind: 'approve' })));
  if (result.kind !== 'command') throw new Error('Expected a resolution operation');
  resultValue(await host.accept(({ store }) => store.undo(result.opId)));
  await check();
  expect(host.active()!.store.get().questions[questionId].draft).toMatchObject({ text: '', sources: [] });
}

async function expectRace(
  host: RunningHost, target: Target, mode: Mode, deleting: boolean, gate: ReturnType<typeof armTarget>,
  folder: string, deliver: () => Promise<void>, fault?: JournalFault,
) {
  const { backend, store } = host.active()!;
  const { dealId, questionId } = target;
  await store.loadDeal(dealId);
  if (mode === 'planning') {
    await expectPlanning(host, target, deleting);
    return;
  }
  const before = await readQuestion(backend, questionId);
  const request = requestFor(target, mode, before, deleting);
  const { admission, opId } = await expectPending(host, gate, request);
  try {
    await deliver();
    const expected = await inspectPeerChanges(folder, questionId);
    const changes = sharedChanges(folder);
    gate.release();
    const result = await admission;
    expect(sharedChanges(folder)).toStrictEqual(changes);
    const after = await readQuestion(backend, questionId);
    expect(after).toStrictEqual(expected.row);
    expect(resultValue(await backend.repo.audit(questionId))).toStrictEqual(expected.audit);
    if (mode === 'revision') {
      expect(result).toStrictEqual({
        ok: false,
        error: {
          kind: 'conflict', recordId: questionId, message: expect.any(String), expected: before.rev, actual: after.rev,
        },
      });
      expect(after.rev).toBe(before.rev + 1);
    } else {
      expectAlternatives(result, target, after, mode !== 'commit');
      expect(after.conflict).toHaveLength(mode === 'commit' ? 2 : 3);
      if (mode === 'commit' && deleting) {
        expect(after.conflict?.map(({ data }) => Question.parse(data).text).sort()).toEqual([
          'Late peer', 'Live peer',
        ]);
      } else {
        expectDeletionSnapshot(after);
      }
    }
    if (fault === 'refused settlement') {
      const operation = resultValue(await backend.repo.get('op', opId))?.envelope.data;
      expect(operation).toMatchObject({ id: opId, state: 'pending', command: request.name });
      expect(store.interruptedOps()).toContainEqual(expect.objectContaining({ id: opId, state: 'interrupted' }));
    } else {
      await expectSettled(host, opId, request);
    }
  } finally {
    gate.release();
    await admission;
  }
}

function expectAlternatives(
  result: unknown, { questionId }: Target, row: Awaited<ReturnType<typeof readQuestion>>, resolving: boolean,
) {
  expect(result).toStrictEqual({
    ok: false,
    error: {
      message: expect.any(String),
      ...(resolving ? { kind: 'conflict', recordId: questionId } : { kind: 'rejected', versions: true }),
      versionConflict: { recordId: questionId, versions: row.conflict },
    },
  });
  expect(row.conflict).toContainEqual(expect.objectContaining({
    data: expect.objectContaining({ text: 'Live peer' }), drafts: [expect.any(String)],
  }));
}

function expectDeletionSnapshot(row: Awaited<ReturnType<typeof readQuestion>>) {
  const removed = row.conflict!.find(({ deleted }) => deleted);
  expect(removed).toMatchObject({ data: undefined, deleted: true, drafts: [], held: { text: 'Original' } });
  expect((removed!.held as Question).rev).not.toBe(row.rev);
}

test.each<{ mode: Mode; deleting: boolean; fault?: JournalFault }>([
  { mode: 'revision', deleting: false },
  { mode: 'revision', deleting: false, fault: 'refused settlement' },
  { mode: 'planning', deleting: false },
  { mode: 'commit', deleting: false },
  { mode: 'commit', deleting: true },
  { mode: 'planning', deleting: true },
  { mode: 'keep live', deleting: false },
  { mode: 'keep deleted', deleting: true },
])('catalog sees peer changes at $mode (delete target: $deleting, fault: $fault)', async (row) => {
  const { mode, deleting, fault } = row;
  const peers = [
    { options: fixture(), label: 'Live peer' },
    { options: fixture(), label: 'Deleting peer' },
    { options: fixture(), label: 'Late peer' },
  ].map(({ options, label }) => ({ options, label, backend: startPeer(options, label) }));
  const options = fixture();
  let host: RunningHost | undefined;
  try {
    const target = await seed(options);
    for (const peer of peers) {
      exchange(options.folder, peer.options.folder);
      resultValue(await peer.backend.repo.sync!());
    }
    const deliver = async (indexes: number[]) => {
      for (const index of indexes) {
        const peer = peers[index];
        await peerChange(peer.backend, target, peer.label, index === 1);
        exchange(peer.options.folder, options.folder);
      }
    };
    if (mode === 'planning' || mode.startsWith('keep')) await deliver([0, 1]);
    const gate = armTarget(target, fault);
    const storeServices = mode === 'planning' ? hostServices : gate.services;
    host = resultValue(await startHost({ ...options, storeServices }));
    // A late tombstone would hit the insert guard before plain DeleteQuestion reaches the delete guard (#1739).
    const competingPeers = deleting ? [0, 2] : [0, 1];
    const latePeers = mode === 'commit' ? competingPeers : [2];
    await expectRace(host, target, mode, deleting, gate, options.folder, () => deliver(latePeers), fault);
  } finally {
    await host?.close();
    await Promise.all(peers.map(({ backend }) => backend.close()));
    for (const { options } of peers) options.clean();
    options.clean();
  }
}, processTimeout);

test.each(['write', 'delete'] as const)('catalog repository reports the heads missing from a stale seen set on %s',
  async (attempt) => {
    const options = fixture();
    const other = fixture();
    const { dealId, questionId: id } = await seed(options);
    exchange(options.folder, other.folder);
    const office = startPeer(options, 'Office');
    const home = startPeer(other, 'Home');
    try {
      const saveNote = async (backend: Backend, actor: string) => {
        const data = Tombstone.parse({ kind: 'question', id, dealId, at, actor, title: actor, snapshot: { actor } });
        resultValue(await backend.repo.transaction({
          writes: [{ kind: 'tombstone', id, expectedRev: null, data }],
        }));
        return data;
      };
      const data = await saveNote(office, 'Office');
      await saveNote(home, 'Home');
      exchange(other.folder, options.folder);
      resultValue(await office.repo.sync!());
      const current = resultValue(await office.repo.get('tombstone', id))!;
      const versions = current.conflict!;
      expect(versions).toHaveLength(2);
      const seen = [versions.find(({ here }) => here)!.id];
      const change = { id, kind: 'tombstone' as const, expectedRev: current.rev, seen };
      const tx: Transaction = attempt === 'write'
        ? { writes: [{ ...change, data: { ...data, title: 'Refused edit' } }] }
        : { writes: [], deletes: [change] };
      expect(await office.repo.transaction(tx)).toStrictEqual({
        ok: false,
        error: {
          kind: 'conflict', recordId: id, message: expect.any(String), versionConflict: { recordId: id, versions },
        },
      });
      expect(resultValue(await office.repo.get('tombstone', id))).toStrictEqual(current);
    } finally {
      await Promise.all([office.close(), home.close()]);
      options.clean();
      other.clean();
    }
  }, processTimeout);

const draftText = '  Drafted response.  ';

test.each([
  { name: 'UseAsResponse', current: '  Peer response.  ', seen: '  Peer response.  ', kind: 'rejected' },
  { name: 'UseAsResponse', current: '   ', seen: '   ', kind: 'rejected' },
  { name: 'AcceptDraft', current: '  Peer response.  ', seen: '  Peer response.  ', kind: 'conflict' },
  { name: 'AcceptDraft', current: '   ', seen: '   ', kind: 'conflict' },
])('Store $name returns the stale values it compared against "$current"', async ({ name, current, seen, kind }) => {
  let target!: Awaited<ReturnType<typeof seed>>;
  const confirmed = 'Response before confirmation';
  const intent = name === 'AcceptDraft' ? draftText : '  Chat response.  ';
  await withCatalogHost(async (host) => {
    const { dealId, questionId: recordId } = target;
    const { store } = host.active()!;
    await store.loadDeal(dealId);
    await noCatalogEffects(host, async (store) => {
      const input = { dealId, questionId: recordId, over: confirmed, replace: true, text: '  Chat response.  ' };
      expect(await store.dispatch(store.commandNamed(name)!, input)).toStrictEqual({
        ok: false,
        error: { kind, reason: 'changedElsewhere', message: 'Changed elsewhere', recordId,
          stale: { recordId, base: confirmed, current: seen, intent } },
      });
    }, recordId);
  }, async (options) => {
    target = await seed(options);
    const backend = composeBackend(options.backendOptions(options.folder));
    try {
      const { questionId: id } = target;
      const row = resultValue(await backend.repo.get('question', id))!;
      const question = Question.parse(row.envelope.data);
      const draft = { status: 'found', text: draftText, sources: [], forWording: wordingHash(question.text) };
      const data = { ...question, response: current, draft };
      resultValue(await backend.repo.transaction({
        writes: [{ kind: 'question', id, expectedRev: row.rev, data }],
      }));
    } finally {
      await backend.close();
    }
  });
}, processTimeout);
