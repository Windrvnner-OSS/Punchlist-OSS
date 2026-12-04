// @vitest-environment node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { ulidIds } from '../../src/adapters/mocks';
import { composeBackend } from '../../src/backend/compose';
import { Operation, Question, type Finding } from '../../src/domain/model';
import { resultValue, type Result } from '../../src/domain/result';
import type { ActionOutcome, CatalogRequest } from '../../src/app/dispatchCatalog';
import { connectLocal } from '../../src/host/localSocket';
import { ownershipEndpoint } from '../../src/host/ownership';
import { readFrames, WIRE_VERSION, writeFrame } from '../../src/host/socketFrames';
import type { connectOrStart } from '../../src/host/connect';
import {
  base, buildFixture, cleanFixture, fixture, fixtureCall, processHost, processTimeout, readDurable, seed,
} from './hostLifecycleHarness';
import type { ViewSnapshot } from '../../src/app/hostChanges';
import { callerView } from './hostEchoHarness';
import { checkUndoPortfolio, pastedRows, seedUndoPortfolio } from './hostConfirmationPortfolio';

let enabled: string;
let disabled: string;

beforeAll(async () => {
  disabled = await buildFixture(false);
  enabled = await buildFixture();
}, processTimeout);
afterAll(() => {
  cleanFixture(enabled);
  cleanFixture(disabled);
});

async function connector(directory = enabled): Promise<typeof connectOrStart> {
  const built = await import(pathToFileURL(path.join(directory, 'connect.mjs')).href);
  return built.connectOrStart;
}

test('both transports share a hosted catalog and keep confirmation receipts private', async () => {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options);
  const connect = await connector();
  const outside = resultValue(await connect(options.install, 'outside'));
  const other = resultValue(await connect(options.install, 'outside'));
  try {
    const view = callerView(host);
    await view.attach();
    expect(outside.epoch).toBe(host.hello.epoch);
    expect(other.epoch).toBe(host.hello.epoch);
    host.ipc.send('command', { kind: 'catalog.describe', id: 'discovery' });
    expect(await host.ipc.next('discovery')).toEqual(await outside.catalog.describe());
    const request = { name: 'DeleteQuestion', input: { dealId: input.dealId, questionId: input.questionId } };
    const preview = resultValue(await outside.catalog.dispatch(request));
    expect(preview).toMatchObject({ kind: 'confirmation' });
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    expect(await other.catalog.confirm(preview.receipt, { kind: 'approve' })).toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    const deleted = resultValue(await outside.catalog.confirm(preview.receipt, { kind: 'approve' }));
    if (deleted.kind !== 'command') throw new Error('Expected command');
    host.ipc.send('command', {
      kind: 'catalog.dispatch', value: { name: 'Undo', input: { opId: deleted.opId } }, id: 'undo',
    });
    const undone = resultValue(await host.ipc.next('undo') as Result<ActionOutcome>);
    if (undone.kind !== 'command') throw new Error('Expected Undo command');
    const authority = await fixtureCall(host, 'host view') as ViewSnapshot;
    const replica = await view.revision(authority.revision);
    expect(replica.view.buckets.ops[deleted.opId]).toMatchObject({ state: 'succeeded', undoneBy: undone.opId });
    expect(replica.view.buckets.questions[input.questionId]).toMatchObject({ text: 'Original' });
    expect(await view.effects()).toEqual(expect.arrayContaining([deleted.opId, undone.opId].flatMap((id) => [
      { kind: 'operation', id, state: 'pending' },
      { kind: 'operation', id, state: 'succeeded' },
    ])));
  } finally {
    await outside.close();
    await other.close();
    await host.close();
  }
}, processTimeout);

test('outside transport refuses setup actions, forged scope and a copied window receipt', async () => {
  const options = fixture();
  const { dealId, questionId } = await seed(options);
  const host = await processHost(options);
  const connect = await connector();
  const outside = resultValue(await connect(options.install, 'outside'));
  try {
    const preview = await fixtureCall(host, 'window confirmation', { dealId, questionId }) as ActionOutcome;
    if (preview.kind !== 'confirmation') throw new Error('Expected a window receipt');
    const names = resultValue(await outside.catalog.describe()).map(({ name }) => name);
    const requests = [
      { name: 'StartInstall', input: {} },
      { name: 'SignInStatus', input: {} },
      { name: 'StartSso', input: {} },
      { name: 'UseApiKey', input: { key: 'synthetic-credential-sentinel' } },
      { name: 'SharedFolderStatus', input: {} },
      { name: 'PickSharedFolder', input: {} },
      { name: 'UseSharedFolder', input: { path: 'Shared folder' } },
      { name: 'SignInFromNotice', input: {} },
    ];
    for (const request of requests) {
      expect(names).not.toContain(request.name);
      expect(await outside.catalog.dispatch(request)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
      const forged = { ...request, scope: 'window' };
      expect(await outside.catalog.dispatch(forged)).toMatchObject({ ok: false, error: { kind: 'invalid' } });
    }

    expect(await outside.catalog.confirm(preview.receipt, { kind: 'approve' })).toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    expect(await fixtureCall(host, 'setup calls')).toBe(0);
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);

test('the public socket retries a durable operation once and the inherited peer sees it settled', async () => {
  const options = fixture();
  const input = await seed(options);
  const backend = composeBackend(options.backendOptions(options.folder));
  const opId = ulidIds.next('op');
  try {
    const question = resultValue(await backend.repo.get('question', input.questionId))!;
    const operation = Operation.parse({
      id: opId, command: 'EditQuestionField', input, dealId: input.dealId, targets: [input.questionId],
      state: 'interrupted', startedAt: new Date(base).toISOString(), baseRevs: { [input.questionId]: question.rev },
    });
    resultValue(await backend.repo.transaction({
      writes: [{ kind: 'op', id: opId, data: operation, expectedRev: null }],
    }));
  } finally {
    await backend.close();
  }
  const host = await processHost(options);
  const connect = await connector();
  const outside = resultValue(await connect(options.install, 'outside'));
  try {
    const names = resultValue(await outside.catalog.describe());
    expect(names).toContainEqual(expect.objectContaining({ name: 'Retry', confirms: false }));
    const request = { name: 'Retry', input: { opId } };
    await expect(outside.catalog.dispatch(request)).resolves.toMatchObject({
      ok: true, value: { kind: 'command', opId },
    });
    expect(await callerRequest(host, 'catalog.dispatch', request)).toMatchObject({ ok: false });
    const durable = await readDurable(options, input.questionId);
    expect(durable.text).toBe(input.value);
    expect(durable.operation).toMatchObject({ id: opId, state: 'succeeded' });
    expect(durable.audit.filter((entry) => entry.opId === opId)).toHaveLength(1);
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);

test('inherited confirmation commits and refuses a stolen receipt', async () => {
  const options = fixture();
  const { dealId, questionId } = await seed(options);
  const host = await processHost(options);
  const connect = await connector();
  const outside = resultValue(await connect(options.install, 'outside'));
  try {
    const request = { name: 'DeleteQuestion', input: { dealId, questionId } };
    const preview = resultValue(await callerRequest(host, 'catalog.dispatch', request) as Result<ActionOutcome>);
    if (preview.kind !== 'confirmation') throw new Error('Expected inherited confirmation');
    const answer = { kind: 'approve' } as const;
    await expect(outside.catalog.confirm(preview.receipt, answer)).resolves.toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    const result = await callerRequest(host, 'catalog.confirm', { receipt: preview.receipt, answer });
    const deleted = resultValue(result as Result<ActionOutcome>);
    if (deleted.kind !== 'command') throw new Error('Expected inherited deletion');
    const backend = composeBackend(options.backendOptions(options.folder));
    try {
      expect(resultValue(await backend.repo.get('question', questionId))).toBeNull();
      expect(resultValue(await backend.repo.audit(questionId))).toContainEqual(
        expect.objectContaining({ kind: 'deleted', opId: deleted.opId }),
      );
    } finally {
      await backend.close();
    }
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);

test.each(['outside', 'inherited'] as const)('%s detach before accept writes nothing', async (transport) => {
  await detachmentCase(transport, 'before');
}, processTimeout);

test.each(['outside', 'inherited'] as const)('%s detach after accept commits once', async (transport) => {
  await detachmentCase(transport, 'after');
}, processTimeout);

async function detachmentCase(transport: 'outside' | 'inherited', stage: 'before' | 'after') {
  const options = fixture();
  const input = await seed(options);
  const host = await processHost(options, base, { PUNCHLIST_FIXTURE_CATALOG_BARRIER: stage });
  const connect = await connector();
  const outside = transport === 'outside' ? resultValue(await connect(options.install, 'outside')) : undefined;
  const request = { name: 'EditQuestionField', input };
  try {
    if (stage === 'after') await host.command('arm', 'hold');
    const response = outside ? outside.catalog.dispatch(request) : callerRequest(host, 'catalog.dispatch', request);
    const barrier = stage === 'before' ? 'catalog preaccept' : 'pending';
    await host.control.next(barrier);
    if (outside) await outside.close();
    else await callerRequest(host, 'catalog.close', null);
    await host.control.next(transport === 'outside' ? 'public detach' : 'detach');
    host.control.send(stage === 'before' ? 'release catalog' : 'release');
    await host.control.next(stage === 'before' ? 'catalog preaccept finished' : 'target');
    expect(await response).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
    const reconnected = resultValue(await connect(options.install, 'outside'));
    try {
      expect(reconnected.epoch).toBe(host.hello.epoch);
      const question = await reconnected.catalog.dispatch({
        name: 'GetQuestion', input: { deal: input.dealId, question: input.questionId },
      });
      expect(question).toMatchObject({
        ok: true, value: { kind: 'action', data: { text: stage === 'before' ? 'Original' : input.value } },
      });
      const durable = await readDurable(options, input.questionId);
      if (stage === 'before') {
        expect(durable.text).toBe('Original');
        expect(durable.edit).toBeUndefined();
      } else {
        expect(durable.text).toBe(input.value);
        expect(durable.operation).toMatchObject({ state: 'succeeded' });
        expect(durable.audit.filter(({ opId }) => opId === durable.operation.id)).toHaveLength(1);
        expect(durable.audit.filter(({ kind }) => kind === 'edited')).toHaveLength(1);
      }
    } finally {
      await reconnected.close();
    }
  } finally {
    await outside?.close();
    await host.close();
  }
}

function callerRequest(host: Awaited<ReturnType<typeof processHost>>, kind: string, value: unknown) {
  const id = randomUUID();
  host.ipc.send('command', { kind, id, value });
  return host.ipc.next(id);
}

test('inherited and public catalog checks contend in both directions', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const host = await processHost(options, base, { PUNCHLIST_FIXTURE_WORK: 'check' });
  const connect = await connector();
  const outside = resultValue(await connect(options.install, 'outside'));
  const inherited = (request: CatalogRequest) => callerRequest(host, 'catalog.dispatch', request);
  const publicRequest = (request: CatalogRequest) => outside.catalog.dispatch(request);
  let activeCheck: Promise<unknown> | undefined;
  try {
    const names = resultValue(await outside.catalog.describe()).map(({ name }) => name);
    expect(names).toContain('CheckEverything');
    expect(names).toContain('Reassess');
    expect(names).not.toContain('PollDealCheck');
    for (const [active, waiting] of [[inherited, publicRequest], [publicRequest, inherited]] as const) {
      const request = { name: 'CheckEverything', input: { dealId, deep: true } };
      activeCheck = active(request);
      const observed = await Promise.race([activeCheck, host.control.next('check started')]);
      expect(observed).toMatchObject({ dealId, deep: true });
      expect(await waiting(request)).toMatchObject({ ok: false, error: { reason: 'busy' } });
      host.control.send('release check');
      expect(await activeCheck).toMatchObject({ ok: true });
    }
    const page = { name: 'OpenCitedPage', input: { dealId, doc: 'Doc.pdf', docId: 'doc', loc: '' } };
    for (const dispatch of [inherited, publicRequest]) {
      expect(await dispatch(page)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    }
  } finally {
    host.control.send('release check');
    await Promise.allSettled([activeCheck]);
    await outside.close();
    await host.close();
  }
}, processTimeout);

test('Reassess reaches the selected finding on both hosted transports', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const host = await processHost(options, base, { PUNCHLIST_FIXTURE_WORK: 'check' });
  const connect = await connector();
  const outside = resultValue(await connect(options.install, 'outside'));
  const inherited = (request: CatalogRequest) => callerRequest(host, 'catalog.dispatch', request);
  const external = (request: CatalogRequest) => outside.catalog.dispatch(request);
  try {
    for (const [index, dispatch] of [inherited, external].entries()) {
      const title = `Finding ${index + 1}`;
      const created = await dispatch({
        name: 'CreateFinding', input: { dealId, title, workstream: 'Legal', body: ['Original detail.'] },
      });
      expect(created).toMatchObject({ ok: true, value: { kind: 'command' } });
      const snapshot = await fixtureCall(host, 'snapshot') as { findings: Record<string, Finding> };
      const selected = Object.values(snapshot.findings).find((finding) => finding.title === title);
      expect(selected).toBeDefined();
      const input = { dealId, findingId: selected!.id };
      const request = dispatch({ name: 'Reassess', input });
      const started = host.control.next('reassess started');
      expect(await request).toMatchObject({ ok: true, value: { kind: 'command' } });
      expect(await started).toEqual(input);
      host.control.send('release reassess');
    }
  } finally {
    host.control.send('release reassess');
    await outside.close();
    await host.close();
  }
}, processTimeout);

test('a default-off host allows inherited catalog requests only', async () => {
  const options = fixture();
  await seed(options);
  const host = await processHost(options, base, {}, undefined, disabled);
  try {
    const connect = await connector(disabled);
    await expect(connect(options.install, 'outside')).resolves.toMatchObject({
      ok: false, error: { reason: 'unavailable' },
    });
    await expect(callerRequest(host, 'catalog.describe', null)).resolves.toMatchObject({ ok: true });
  } finally {
    await host.close();
  }
}, processTimeout);

test('both transports reply when catalog admission throws', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const host = await processHost(options, base, { PUNCHLIST_FIXTURE_CATALOG_BARRIER: 'throw' });
  const connect = await connector();
  const outside = resultValue(await connect(options.install, 'outside'));
  try {
    const request = { name: 'GetDeal', input: { deal: dealId } };
    const inherited = await callerRequest(host, 'catalog.dispatch', request);
    expect(inherited).toMatchObject({
      ok: false, error: { kind: 'failed', message: expect.stringContaining('Fixture catalog failure') },
    });
    await expect(outside.catalog.dispatch(request)).resolves.toEqual(inherited);
    await expect(outside.catalog.describe()).resolves.toMatchObject({ ok: true });
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);

test('catalog transport validates payloads and correlates concurrent responses', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const host = await processHost(options);
  const connect = await connector();
  const outside = resultValue(await connect(options.install, 'outside'));
  try {
    for (const send of [
      (request: unknown) => callerRequest(host, 'catalog.dispatch', request),
      (request: unknown) => outside.catalog.dispatch(request as CatalogRequest),
    ]) {
      const requests = [
        { name: 'GetDeal', input: { deal: dealId }, authority: 'desktop' },
        { name: 'GetDeal', input: { deal: dealId } },
        { name: 'ApplyQaImport', input: null },
      ];
      await expect(Promise.all(requests.map(send))).resolves.toMatchObject([
        { ok: false, error: { kind: 'invalid' } },
        { ok: true, value: { kind: 'action', data: { id: dealId } } },
        { ok: false, error: { kind: 'invalid' } },
      ]);
    }
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);

test('catalog validates both deal deletion stages and invalidates a receipt on restart', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const connect = await connector();
  const first = await processHost(options);
  const outside = resultValue(await connect(options.install, 'outside'));
  const request = { name: 'DeleteDeal', input: { dealId } };
  let receipt: string;
  try {
    const pending = resultValue(await outside.catalog.dispatch(request));
    if (pending.kind !== 'confirmation') throw new Error('Expected confirmation');
    receipt = pending.receipt;
  } finally {
    await outside.close();
    await first.close();
  }
  const second = await processHost(options);
  const current = resultValue(await connect(options.install, 'outside'));
  try {
    expect(current.epoch).not.toBe(outside.epoch);
    await expect(current.catalog.confirm(receipt, { kind: 'typeName', name: 'Project Journal fixture' }))
      .resolves.toMatchObject({ ok: false, error: { kind: 'notFound' } });
    const prompt = resultValue(await current.catalog.dispatch(request));
    if (prompt.kind !== 'confirmation') throw new Error('Expected confirmation');
    expect(prompt.stage).toBe('typeDealName');
    const answer = { kind: 'typeName', name: 'Project Journal fixture' } as const;
    const final = resultValue(await current.catalog.confirm(prompt.receipt, answer));
    if (final.kind !== 'confirmation') throw new Error('Expected confirmation');
    expect(final.stage).toBe('deleteFinal');
    const deleted = resultValue(await current.catalog.confirm(final.receipt, { kind: 'approve' }));
    if (deleted.kind !== 'command') throw new Error('Expected command');
    await expect(current.catalog.dispatch({ name: 'Undo', input: { opId: deleted.opId } }))
      .resolves.toMatchObject({ ok: false, error: { kind: 'rejected' } });
    await expect(current.catalog.dispatch({ name: 'GetDeal', input: { deal: dealId } }))
      .resolves.toMatchObject({ ok: false, error: { kind: 'notFound' } });
  } finally {
    await current.close();
    await second.close();
  }
}, processTimeout);

test('one outside Undo reverses one desktop portfolio import', async () => {
  const options = fixture();
  const seeded = await seedUndoPortfolio(options);
  const host = await processHost(options);
  const connect = await connector();
  const outside = resultValue(await connect(options.install, 'outside'));
  try {
    const rows = pastedRows();
    expect(rows).toHaveLength(2376);
    const pending = resultValue(await callerRequest(host, 'catalog.dispatch', {
      name: 'ApplyQaImport', input: { dealId: seeded.target, rows },
    }) as Result<ActionOutcome>);
    if (pending.kind !== 'confirmation') throw new Error('Expected portfolio import confirmation');
    expect(await readPortfolioQuestions(options, seeded.target)).toEqual([]);
    const applied = resultValue(await callerRequest(host, 'catalog.confirm', {
      receipt: pending.receipt, answer: { kind: 'approve' },
    }) as Result<ActionOutcome>);
    const opId = importOperationId(applied);
    const before = await readPortfolioQuestions(options, seeded.target);
    expect(before.map(({ id }) => id)).toHaveLength(new Set(before.map(({ id }) => id)).size);
    expect(before.sort((first, second) => first.n - second.n).map(({ n, text }) => ({ n, text })))
      .toEqual(rows.map(({ n, text }) => ({ n, text })));
    const undone = resultValue(await outside.catalog.dispatch({ name: 'Undo', input: { opId } }));
    if (undone.kind !== 'command') throw new Error('Expected one inverse operation');
    const repo = composeBackend(options.backendOptions(options.folder));
    try {
      await checkUndoPortfolio(repo.repo, seeded, opId, undone.opId, before);
    } finally {
      await repo.close();
    }
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);

test('a spreadsheet path dropped into the host imports through one approval', async () => {
  const options = fixture();
  const seeded = await seedUndoPortfolio(options);
  const host = await processHost(options);
  const rows = pastedRows();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-drop-'));
  const file = path.join(folder, 'Counsel log.csv');
  const lines = rows.map(({ n, text }) => `${n},"${text.replaceAll('"', '""')}",Counsel`);
  fs.writeFileSync(file, ['No.,Question,Submitted by', ...lines].join('\r\n'));
  try {
    const pending = resultValue(await callerRequest(host, 'catalog.dispatch', {
      name: 'ApplyQaImport', input: { dealId: seeded.target, path: file },
    }) as Result<ActionOutcome>);
    if (pending.kind !== 'confirmation') throw new Error('Expected the dropped file to ask for approval');
    expect(await readPortfolioQuestions(options, seeded.target)).toEqual([]);
    const applied = resultValue(await callerRequest(host, 'catalog.confirm', {
      receipt: pending.receipt, answer: { kind: 'approve' },
    }) as Result<ActionOutcome>);
    expect(applied).toMatchObject({ kind: 'action', data: { created: rows.length } });
    const stored = await readPortfolioQuestions(options, seeded.target);
    expect(stored.sort((first, second) => first.n - second.n).map(({ n, text }) => ({ n, text })))
      .toEqual(rows.map(({ n, text }) => ({ n, text })));
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
    await host.close();
  }
}, processTimeout);

function importOperationId(applied: ActionOutcome) {
  const data = applied.kind === 'action' ? applied.data as { opId?: string } : undefined;
  if (!data?.opId) throw new Error('Expected one import operation');
  return data.opId;
}

async function readPortfolioQuestions(options: ReturnType<typeof fixture>, dealId: string) {
  const backend = composeBackend(options.backendOptions(options.folder));
  try {
    const records = resultValue(await backend.repo.list('question', dealId));
    return records.map(({ envelope }) => Question.parse(envelope.data));
  } finally {
    await backend.close();
  }
}

test('incompatible and malformed public frames retire only the sending connection', async () => {
  const options = fixture();
  await seed(options);
  const host = await processHost(options);
  const connect = await connector();
  const outside = resultValue(await connect(options.install, 'outside'));
  const endpoint = await ownershipEndpoint(options.install);
  try {
    for (const version of [WIRE_VERSION - 1, WIRE_VERSION]) {
      const raw = await connectLocal(endpoint);
      try {
        const frames = readFrames(raw);
        expect((await frames.next()).value).toMatchObject({ kind: 'hello', epoch: outside.epoch });
        await writeFrame(raw, { kind: 'hello', version, installId: outside.installId, epoch: null });
        if (version === WIRE_VERSION) raw.write('{"kind":"request","id":"malformed","method":42,"payload":null}\n');
        expect((await frames.next()).done).toBe(true);
      } finally {
        raw.destroy();
      }
    }
    await expect(outside.catalog.describe()).resolves.toMatchObject({ ok: true });
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);

test('inherited Undo takes back an outside import and refuses after a later edit', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const host = await processHost(options);
  const connect = await connector();
  const outside = resultValue(await connect(options.install, 'outside'));
  try {
    const [row] = pastedRows();
    const imported = async (text: string) => {
      const pending = resultValue(await outside.catalog.dispatch({
        name: 'ApplyQaImport', input: { dealId, rows: [{ ...row, n: 2, text }] },
      }));
      if (pending.kind !== 'confirmation') throw new Error('Expected import confirmation');
      return importOperationId(resultValue(await outside.catalog.confirm(pending.receipt, { kind: 'approve' })));
    };
    const undo = (opId: string) => callerRequest(host, 'catalog.dispatch', { name: 'Undo', input: { opId } });
    const undone = await undo(await imported('Initial import'));
    expect(undone).toMatchObject({ ok: true, value: { kind: 'command' } });
    const opId = await imported('Later import');
    const [target] = (await readPortfolioQuestions(options, dealId)).filter(({ text }) => text === 'Later import');
    resultValue(await outside.catalog.dispatch({
      name: 'EditQuestionField', input: { dealId, questionId: target.id, field: 'text', value: 'Changed later' },
    }));
    expect(await undo(opId)).toMatchObject({
      ok: false, error: { kind: 'rejected', message: 'Changed since — undo refused' },
    });
    const questions = await readPortfolioQuestions(options, dealId);
    expect(questions.find(({ id }) => id === target.id)?.text).toBe('Changed later');
  } finally {
    await outside.close();
    await host.close();
  }
}, processTimeout);
