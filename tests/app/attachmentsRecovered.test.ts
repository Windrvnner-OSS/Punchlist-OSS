import path from 'node:path';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { hostPreferences } from '../../src/backend/hostPreferences';
import { tmp } from '../backend/docsKit';
import { describe, it, expect, vi } from 'vitest';
import { DeleteDeal } from '../../src/app/commands/deals';
import { EditQuestionField } from '../../src/app/commands/questions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { filesSendable, followCopies } from '../../src/app/attachments';
import { AttachmentRecovery } from '../../src/app/attachmentRecovery';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { make } from './dealKit';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { Store } from '../../src/app/store';
import { dealQuestions } from '../../src/app/state';
import { fail, ok } from '../../src/domain/result';
import { MemoryLocal } from '../adapters/local';
import { gate } from '../fixtures/gate';
import { okd, syncAll, twoPcs, type PC } from './pcs';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const ROWS = Array.from({ length: 2000 }, (_, i) => ({
  n: i + 1, text: `Please provide the lender consent for facility ${i + 1}.`, askedBy: 'Lender A', received: '',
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
      if (delayUpload) await docs.started.promise;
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

it('Saving a carry keeps its neighbors', async () => {
  const { store } = make();
  const { docs, local } = store.services;
  const deal = (index: number) => `d_${String(index).padStart(26, '0')}`;
  const key = 'attachment-carries';
  const rows: unknown[] = Array.from({ length: 1000 }, (_, index) => ({
    original: deal(index), copy: deal(index + 1001), since: 1, opaque: { original: index },
  }));
  rows[500] = { original: deal(500), copy: deal(1501), since: 'unreadable' };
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

it('names the file containing an unreadable saved carry queue without replacing it', () => {
  const root = tmp();
  const files = nodeFolder(root);
  const original = '{"attachment-carries":{}}';
  files.write('preferences.json', original);
  const local = hostPreferences(files, vi.fn());
  const { store } = make();
  const opened = new Store({ ...store.services, local });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  const recovery = new AttachmentRecovery(opened);
  try {
    expect(notes).toContainEqual({
      what: expect.stringContaining(path.join(root, 'preferences.json')),
      text: 'The saved attachment carry queue is not a list',
    });
    expect(files.read('preferences.json')).toBe(original);
  } finally {
    recovery.stop();
    opened.closing();
    installErrorNotes(undefined);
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
