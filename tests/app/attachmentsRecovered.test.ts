import { diligenceQuestions } from '../backend/dealList';
import { processDeadlines } from '../setup/processDeadlines';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { hostPreferences } from '../../src/backend/hostPreferences';
import { tmp } from '../backend/docsKit';
import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { DeleteDeal } from '../../src/app/commands/deals';
import { CreateQuestion, EditQuestionField } from '../../src/app/commands/questions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { filesSendable, followCopies } from '../../src/app/attachments';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { make } from './dealKit';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { AttachmentRecovery } from '../../src/app/attachmentRecovery';
import { control } from '../../src/control';
import { STALE_MS, Store } from '../../src/app/store';
import { dealQuestions } from '../../src/app/state';
import { fail, ok, resultValue } from '../../src/domain/result';
import { MemoryLocal } from '../adapters/local';
import { gate } from '../fixtures/gate';
import { okd, syncAll, twoPcs, type PC } from './pcs';
import { waitForStep } from '../deadlines';

import { copyRecoveryDisk, recoveryApp, recoveryDeal } from './recoveryKit';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const wording = diligenceQuestions();
const ROWS = Array.from({ length: 2000 }, (_, i) => ({
  n: i + 1, text: wording[i], askedBy: 'Lender A', received: '',
  workstream: 'Legal', priority: '' as const, response: '', respondedBy: '', responded: '', status: '' as const,
}));

/** B changes the deal while A, not having seen it, deletes it: B keeps the deal as a copy */
async function deleteUnseen(A: PC, B: PC, dealId: string, qid: string) {
  const edit = { dealId, questionId: qid, field: 'text', value: 'Asked offline on B' };
  okd(await B.store.dispatch(EditQuestionField, edit));
  okd(await A.store.dispatch(DeleteDeal, { dealId, typedName: 'Project Proseware' }));
  await syncAll(A, B);
}
async function recoveredCopyId(store: Store) {
  const copy = () => Object.values(store.get().deals).find((deal) => deal.name.endsWith('(recovered)'));
  await expect.poll(copy).toBeDefined();
  return copy()!.id;
}

function standInDocumentFolders(B: PC, dealId: string, delayUpload: boolean) {
  const doc = 'Executed facility agreement.pdf';
  const docId = 'executed-facility-agreement';
  let finishUpload = () => {};
  const upload = new Promise<void>((resolve) => { finishUpload = resolve; });
  const source = new Set<string>();
  const destination = new Set<string>();
  const carries: string[] = [];
  const docs = B.store.services.docs;
  let available = false;
  const started = gate<void>();
  docs.attach = async () => {
    started.resolve();
    if (delayUpload) await upload;
    source.add(docId);
    return ok({ doc, docId });
  };
  docs.carryAttached = async (_from, to) => {
    carries.push(to);
    if (!available && (!delayUpload || source.size)) {
      return fail({ kind: 'unreachable', message: 'Folder unavailable' });
    }
    for (const id of source) destination.add(id);
    return ok({ written: source.size, unresolved: 0 });
  };
  docs.unsendable = async (deal, ids) => ok(ids.filter((id) => !(deal === dealId ? source : destination).has(id)));
  return { doc, docId, started, finishUpload, source, destination, carries, reconnect: () => { available = true; } };
}

describe('attachment carry after a restart (#744)', () => {
  it.each([
    { caseName: 'the first carry missed the unfinished upload', delayUpload: true, olderCopy: false },
    { caseName: 'the first carry and the startup carry were refused', delayUpload: false, olderCopy: false },
    { caseName: 'the copy predates the persisted carry', delayUpload: false, olderCopy: true },
  ])('carries a published attachment after restart when $caseName', async ({ delayUpload, olderCopy }) => {
    const { A, B, dealId, qid } = await twoPcs();
    const docs = standInDocumentFolders(B, dealId, delayUpload);
    const stop = followCopies(B.store);
    try {
      const catalog = createCatalogSession(B.store);
      const attached = catalog.dispatch({ name: 'AttachChatFile', input: { dealId }, fileGrant: 'file' },
        () => ok({ name: docs.doc, arrayBuffer: async () => Uint8Array.of(1).buffer }));
      if (delayUpload) await waitForStep(docs.started.promise, 'the attachment upload to start');
      else expect(await attached).toMatchObject({ ok: true });
      await deleteUnseen(A, B, dealId, qid);
      await expect.poll(() => docs.carries.length).toBeGreaterThan(0);
      docs.finishUpload();
      expect(await attached).toMatchObject({ ok: true });
      catalog.dispose();
      const copyId = await recoveredCopyId(B.store);
      expect(copyId).not.toBe(dealId);
      expect(docs.source.has(docs.docId)).toBe(true);
      expect(docs.destination.has(docs.docId)).toBe(false);

      stop();
      const local = olderCopy ? new MemoryLocal() : B.store.services.local;
      const reopened = new Store({ ...B.store.services, local });
      vi.useFakeTimers();
      if (delayUpload || olderCopy) docs.reconnect();
      const stopReopened = followCopies(reopened);
      try {
        await reopened.boot();
        const sendable = () => filesSendable(reopened, copyId, [docs]);
        if (!delayUpload && !olderCopy) {
          await expect(sendable()).resolves.toBe(false);
          docs.reconnect();
          await vi.advanceTimersByTimeAsync(30_000);
          expect(docs.destination.has(docs.docId)).toBe(true);
        }
        await expect(sendable()).resolves.toBe(true);
        expect(docs.destination.has(docs.docId)).toBe(true);
      } finally {
        stopReopened();
        reopened.closing();
        vi.useRealTimers();
      }
    } finally {
      stop();
      A.store.closing();
      B.store.closing();
      await A.repo.close();
      await B.repo.close();
    }
  });
});

it('keeps every imported question and the offline edit when recovering a deal at scale', async () => {
  const { A, B, dealId, qid } = await twoPcs();
  let previous = B.store.get();
  const reusedFirmList: boolean[] = [];
  const stopWatching = B.store.subscribe((next) => {
    if (previous.questions[qid] && !next.questions[qid]) {
      reusedFirmList.push(next.firmList === previous.firmList);
    }
    previous = next;
  });
  try {
    okd(await A.store.dispatch(ImportQuestions, { dealId, rows: ROWS }));
    // B catches up to the import and deletion together after editing its original question offline.
    await deleteUnseen(A, B, dealId, qid);
    expect(B.store.get().questions[qid]).toBeUndefined();
    expect(reusedFirmList).toEqual([true]);

    const copyId = await recoveredCopyId(B.store);
    await B.store.loadDeal(copyId, { gaps: false });
    const copied = dealQuestions(B.store.get(), copyId).map((question) => question.text);
    expect(copied.sort()).toEqual(['Asked offline on B', ...ROWS.map((row) => row.text)].sort());
  } finally {
    stopWatching();
    A.store.closing();
    B.store.closing();
    await A.repo.close();
    await B.repo.close();
  }
});

it('keeps neighboring slots when saving a carry', async () => {
  const { store } = make();
  const { docs, local } = store.services;
  const deal = (index: number) => `d_${String(index).padStart(26, '0')}`;
  const key = 'attachment-carries';
  const rows: unknown[] = Array.from({ length: 1000 }, (_, index) => ({
    original: deal(index), copy: deal(index + 1001), since: 1, opaque: { original: index },
  }));
  rows[500] = { unreadable: 'keep this slot' };
  local.write(key, rows);
  await store.boot();
  const recovery = new AttachmentRecovery(store);
  const notes: ErrorNote[] = [];
  const source = deal(3000);
  const destination = deal(3001);
  docs.carryAttached = async () => ok({ written: 1, unresolved: 0 });
  const write = vi.spyOn(local, 'write').mockReturnValueOnce(fail({ kind: 'failed', message: 'Queue write refused' }));
  installErrorNotes((note) => notes.push(note));
  try {
    await recovery.queue(source, destination);
    expect.soft(notes.map((note) => note.text)).toContain('Queue write refused');
    expect.soft(local.read(key)).toEqual(rows);
    await recovery.run(destination);
    expect.soft(local.read(key)).toEqual(rows);
    local.write(key, { saved: rows });
    await recovery.queue(source, destination);
    expect.soft(local.read(key)).toEqual({ saved: rows });
  } finally {
    write.mockRestore();
    installErrorNotes(undefined);
    recovery.stop();
    store.closing();
  }
});

it('sets a malformed carry queue aside once and runs new carries', async () => {
  const files = nodeFolder(tmp());
  const original = '{"attachment-carries":{},"other":"keep me"}';
  files.write('preferences.json', original);
  const warn = vi.fn();
  const local = hostPreferences(files, warn);
  const { store } = make();
  const carryAttached = vi.fn(async () => ok({ unresolved: 0, written: 1 }));
  const opened = new Store({ ...store.services, local, docs: { ...store.services.docs, carryAttached } });
  const recovery = new AttachmentRecovery(opened);
  const from = 'd_00000000000000000000000001';
  const to = 'd_00000000000000000000000002';
  try {
    await opened.boot();
    await recovery.queue(from, to);
    expect(carryAttached).toHaveBeenCalledWith(from, to);
    expect(local.read('attachment-carries')).toEqual([]);
    expect(local.read('other')).toBe('keep me');
    const backups = files.list().filter((name) => name.startsWith('preferences.json.damaged-'));
    expect(backups.map((name) => files.read(name))).toEqual([original]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('The saved attachment carry queue is not a list'));
  } finally {
    recovery.stop();
    opened.closing();
  }
});

it('carries a saved slot without a usable timestamp without imposing a grace period', async () => {
  const { store } = make();
  const original = 'd_00000000000000000000000001';
  const copy = 'd_00000000000000000000000002';
  const key = 'attachment-carries';
  const { docs, local } = store.services;
  const row = { original, copy, since: 'unreadable', opaque: { keep: true } };
  local.write(key, [row]);
  let unresolved = 1;
  const received = new Set<string>();
  docs.carryAttached = async (from, to) => {
    if (!unresolved) received.add(`${from}:${to}`);
    return ok({ written: 1 - unresolved, unresolved });
  };
  await store.boot();
  const recovery = new AttachmentRecovery(store);
  try {
    expect(recovery.waiting(copy)).toBe(false);
    await recovery.run(copy);
    expect(local.read(key)).toEqual([row]);
    unresolved = 0;
    await recovery.run(copy);
    expect(received).toEqual(new Set([`${original}:${copy}`]));
    expect(local.read(key)).toEqual([]);
  } finally {
    recovery.stop();
    store.closing();
  }
});

it('keeps a downstream carry until its predecessor without a timestamp succeeds', async ({ onTestFinished }) => {
  const app = recoveryApp();
  const { store, repo } = app;
  const original = await recoveryDeal(app);
  const copy = store.services.ids.next('d');
  const nextCopy = store.services.ids.next('d');
  const predecessor = { original, copy, opaque: { keep: true } };
  const downstream = { original: copy, copy: nextCopy, since: Date.now() };
  const key = 'attachment-carries';
  const local = store.services.local;
  local.write(key, [predecessor, downstream]);
  let blocked = true;
  const downstreamRead = gate<void>();
  const predecessorDone = gate<void>();
  const published = new Set([original]);
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  store.services.docs.carryAttached = async (from, to) => {
    if (from === original && blocked) {
      throw new Error('Carry refused', { cause: new Error('Source unavailable') });
    }
    const available = published.has(from);
    if (!blocked && from === original) await downstreamRead.promise;
    if (!blocked && from === copy && !available) {
      downstreamRead.resolve();
      await predecessorDone.promise;
    }
    if (available) published.add(to);
    return ok({ written: Number(available), unresolved: 0 });
  };
  vi.useFakeTimers();
  const recovery = new AttachmentRecovery(store);
  onTestFinished(async () => {
    recovery.stop();
    store.closing();
    vi.useRealTimers();
    installErrorNotes(undefined);
    await repo.close();
  });
  await recovery.run(copy);
  await recovery.run(nextCopy);
  expect(recovery.waiting(copy)).toBe(false);
  expect(notes.map(({ text }) => text).join('\n')).toMatch(/Carry refused[\s\S]*Source unavailable/);
  expect(local.read(key)).toEqual([predecessor, downstream]);
  blocked = false;
  const upstreamRun = recovery.run(copy);
  const downstreamRun = recovery.run(nextCopy);
  await upstreamRun;
  predecessorDone.resolve();
  await downstreamRun;
  expect(local.read(key)).toEqual([downstream]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(published.has(nextCopy)).toBe(true);
  expect(local.read(key)).toEqual([]);
});

async function blockedCarryRecovery(since: number | null = Date.now()) {
  const app = recoveryApp();
  const { store, repo } = app;
  const original = await recoveryDeal(app);
  const copy = store.services.ids.next('d');
  const local = store.services.local;
  const time = since === null ? {} : { since };
  local.write('attachment-carries', [{ original, copy, ...time }]);
  const read = local.read.bind(local);
  let blocked = true;
  vi.spyOn(local, 'read').mockImplementation((key) => {
    if (blocked && key === 'attachment-carries') throw new Error('Carry storage unavailable');
    return read(key);
  });
  const published = new Set([original]);
  store.services.docs.carryAttached = async (from, to) => {
    if (published.has(from)) published.add(to);
    return ok({ written: Number(published.has(from)), unresolved: 0 });
  };
  vi.useFakeTimers();
  const recovery = new AttachmentRecovery(store);
  onTestFinished(async () => {
    recovery.stop();
    store.closing();
    vi.useRealTimers();
    await repo.close();
  });
  const unblock = () => { blocked = false; };
  return { store, original, copy, local, published, recovery, unblock };
}

it('retries the original saved carry after its startup read fails', async () => {
  const { copy, local, published, unblock } = await blockedCarryRecovery();
  expect(published.has(copy)).toBe(false);
  unblock();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(published.has(copy)).toBe(true);
  expect(local.read('attachment-carries')).toEqual([]);
});

it('keeps an untimed saved carry untimed when it is requested again during a read failure', async () => {
  const { store, original, copy, local, recovery, unblock } = await blockedCarryRecovery(null);
  store.services.docs.carryAttached = async () => ok({ written: 0, unresolved: 1 });
  await recovery.queue(original, copy);
  unblock();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(recovery.waiting(copy)).toBe(false);
  expect(local.read('attachment-carries')).toEqual([{ original, copy }]);
});

async function peerDraft() {
  const app = recoveryApp();
  const { store, repo } = app;
  const dealId = await recoveryDeal(app);
  const opId = store.services.ids.next('op');
  resultValue(await store.dispatch(CreateQuestion, { dealId, text: 'What conditions remain?' }));
  const row = dealQuestions(store.get(), dealId)[0];
  const draft = {
    status: 'pending' as const, text: '', sources: [], forWording: 'original', opId, at: store.services.clock.now(),
  };
  resultValue(await repo.transaction({
    writes: [{ kind: 'question', id: row.id, data: { ...row, draft }, expectedRev: row.rev }],
  }));
  const saved = copyRecoveryDisk(app.saved);
  store.closing();
  await repo.close();
  return { saved, dealId, questionId: row.id, opId };
}

it('keeps a pending peer draft until its stored first sighting can be read again', async ({ onTestFinished }) => {
  const { saved, dealId, questionId, opId } = await peerDraft();
  const { store, repo } = recoveryApp(saved);
  const local = store.services.local;
  const key = `draftsSeen:${dealId}`;
  local.write(key, { [opId]: Date.now() - control.timings.draftGiveUp });
  const read = local.read.bind(local);
  let blocked = true;
  vi.spyOn(local, 'read').mockImplementation((entry) => {
    if (blocked && entry === key) throw new Error('Seen times unavailable');
    return read(entry);
  });
  store.services.clock.now = () => new Date(Date.now()).toISOString();
  await store.boot();
  vi.useFakeTimers();
  onTestFinished(async () => {
    store.closing();
    vi.useRealTimers();
    await repo.close();
  });
  await store.loadDeal(dealId, { gaps: false });
  expect(store.get().questions[questionId].draft?.status).toBe('pending');
  blocked = false;
  await vi.advanceTimersByTimeAsync(STALE_MS);
  expect(store.get().questions[questionId].draft?.status).toBe('failed');
});

it('keeps a carry from a recovered copy while its saved predecessor is unreadable', async () => {
  const { store, copy, published, recovery, unblock } = await blockedCarryRecovery();
  const nextCopy = store.services.ids.next('d');
  await recovery.queue(copy, nextCopy);
  unblock();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(published.has(nextCopy)).toBe(true);
});
