import { describe, it, expect, vi } from 'vitest';
import { DeleteDeal } from '../../src/app/commands/deals';
import { EditQuestionField } from '../../src/app/commands/questions';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { filesSendable, followCopies } from '../../src/app/attachments';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { Store } from '../../src/app/store';
import { dealQuestions } from '../../src/app/state';
import { fail, ok } from '../../src/domain/result';
import { MemoryLocal } from '../adapters/local';
import { gate } from '../fixtures/gate';
import { okd, syncAll, twoPcs, type PC } from './pcs';
import { processTimeout, waitForStep } from '../deadlines';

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
