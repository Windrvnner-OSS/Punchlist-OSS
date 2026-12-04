// Making the deal memo from the app: one press, the model's ratings and summary, the records as they stand, and the save dialog.
import { describe, it, expect, vi } from 'vitest';
import { Store } from '../../src/app/store';
import { memRepo } from '../adapters/memRepo';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { CreateQuestion } from '../../src/app/commands/questions';
import { makeMemo, openMemo, runMemo, saveMemo } from '../../src/app/memo';
import { noticeActions } from '../../src/app/undoNotice';
import { retireWindowCatalog, windowCatalog } from '../../src/app/windowCatalog';
import { ok, fail, resultValue } from '../../src/domain/result';
import type { FileSystem, SpreadsheetCodec, AiService } from '../../src/ports';

let t = 0; const clock = { now: () => new Date(Date.UTC(2026, 10, 15, 15, 0, 0, t++)).toISOString() };
let seq = 0; const ids = { next: (p: string) => `${p}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
type Saved = { name: string; bytes: Uint8Array; kinds?: { label: string; ext: string }[] };

/**
 * `pick`: the stand-in save dialog with two kinds, answering with the kind given, or null for canceled. `log` records
 * the order of the dialog, the model and the write.
 */
function make(o: {
  pick?: 'docx' | 'pdf' | null;
  document?: SpreadsheetCodec['document'];
  ai?: Partial<AiService>;
  pickSave?: FileSystem['pickSave'];
  writePicked?: FileSystem['writePicked'];
  openPicked?: FileSystem['openPicked'];
} = {}) {
  const opts = { latency: [0, 0] as [number, number] }; const repo = memRepo(clock.now); const saved: Saved[] = []; const log: string[] = [];
  let asked: { name: string; kinds: { label: string; ext: string }[] } | null = null;
  const fs: FileSystem = { pickFolders: null, pathFor: null, save: async (name, bytes) => { saved.push({ name, bytes }); return ok('saved' as const); },
    ...(o.pick !== undefined ? {
      pickSave: async (name: string, kinds: { label: string; ext: string }[]) => {
        log.push('dialog');
        asked = { name, kinds };
        return o.pickSave ? o.pickSave(name, kinds) : ok(o.pick ? { id: 'p1', ext: o.pick } : null);
      },
      writePicked: async (id: string, bytes: Uint8Array) => {
        log.push(`write ${id}`);
        const result = o.writePicked ? await o.writePicked(id, bytes) : ok('saved' as const);
        if (result.ok) saved.push({ ...asked!, bytes });
        return result;
      },
      openPicked: async (id: string) => {
        log.push(`open ${id}`);
        return o.openPicked ? o.openPicked(id) : ok('opened' as const);
      },
    } : {}) };
  const ai = { ...mockAi(opts, repo), ...o.ai }; const memo = ai.memo!; ai.memo = (dealId) => { log.push('model'); return memo(dealId); };
  const store = new Store({
    repo,
    ai,
    docs: mockDocuments(opts),
    fs,
    sheets: { ...csvCodec, ...(o.document ? { document: o.document } : {}) },
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, saved, log };
}
const twoKinds = async () => ok({ docx: new Uint8Array([1]), pdf: new Uint8Array([2]) });
async function dealWith(store: Store) {
  await store.boot(); await store.dispatch(CreateDeal, { name: 'Southridge', folders: [] }, { quiet: true });
  const dealId = Object.keys(store.get().deals)[0]; await store.loadDeal(dealId);
  await store.dispatch(CreateFinding, { dealId, title: 'Yield above the advisor’s figure', workstream: 'Technical',
    body: ['The advisor supports 2,010. [1]'], sources: [{ doc: 'Advisor report.pdf', loc: 'p. 41', docId: 'doc_a' }] },
    { quiet: true });
  await store.dispatch(CreateFinding, { dealId, title: 'Lock-up differs', workstream: 'Legal' }, { quiet: true });
  await store.dispatch(CreateFinding, { dealId, title: 'Cover is 12 months', workstream: 'Insurance' }, { quiet: true });
  await store.dispatch(CreateQuestion, { dealId, text: 'Which yield?', workstream: 'Technical' }, { quiet: true });
  return dealId;
}
async function actOnMemoNotice(store: Store) {
  const toast = store.get().ui.toasts.at(-1)!;
  expect(toast.action).toEqual({ label: expect.any(String), intentId: expect.any(String) });
  await noticeActions(store, windowCatalog(store)).run(toast);
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);

describe('the deal memo, made from the app', () => {
  it('does not write a picked file returned to a retired catalog', async () => {
    let finish!: (value: { id: string; ext: string }) => void;
    const picked = new Promise<{ id: string; ext: string }>((resolve) => { finish = resolve; });
    const { store, log } = make({ pick: 'pdf', document: twoKinds, pickSave: async () => ok(await picked) });
    const dealId = await dealWith(store);
    const pending = windowCatalog(store).dispatch({ name: 'MakeDealMemo', input: { dealId } });
    expect(log).toEqual(['dialog']);
    retireWindowCatalog(store);
    finish({ id: 'late-picked-id', ext: 'pdf' });
    await pending;
    expect(log).toEqual(['dialog']);
  });

  it('opens only the written picked file through a live window notice', async () => {
    const { store, log } = make({ pick: 'pdf', document: twoKinds });
    const dealId = await dealWith(store);
    const catalog = windowCatalog(store);
    const request = { name: 'MakeDealMemo', input: { dealId } } as const;
    await expect(catalog.dispatch(request)).resolves.toMatchObject({ ok: true });
    const action = store.get().ui.toasts.at(-1)?.action;
    expect(action).toEqual({ label: 'Open', intentId: expect.any(String) });
    const open = { name: 'RunNotice', input: { intentId: action?.intentId } } as const;
    await expect(catalog.dispatch(open)).resolves.toMatchObject({ ok: true });
    await expect(catalog.dispatch(open)).resolves.toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(log).toEqual(['dialog', 'model', 'write p1', 'open p1']);
  });

  it.each(['refused', 'failed'])('shows the %s native Open outcome from the written-file notice', async (kind) => {
    const message = kind === 'refused' ? 'That file can no longer be opened' : 'No viewer available';
    const openPicked = async () => {
      if (kind === 'failed') throw new Error(message);
      return fail({ kind: 'rejected', message });
    };
    const { store, log } = make({ pick: 'docx', document: twoKinds, openPicked });
    const dealId = await dealWith(store);
    await windowCatalog(store).dispatch({ name: 'MakeDealMemo', input: { dealId } });
    expect(store.get().ui.toasts.at(-1)?.action?.label).toBe('Open');
    await actOnMemoNotice(store);
    expect(store.get().ui.toasts.at(-1)).toMatchObject({ text: message, glyph: 'warn' });
    expect(store.get().ui.toasts.some(({ action }) => action?.label === 'Open')).toBe(false);
    expect(log).toEqual(['dialog', 'model', 'write p1', 'open p1']);
  });

  it('returns a typed cancellation without generating or opening a memo', async () => {
    const { store, log } = make({ pick: null, document: twoKinds });
    const dealId = await dealWith(store);
    await expect(saveMemo(store, dealId)).resolves.toEqual(ok({ status: 'canceled' }));
    expect(log).toEqual(['dialog']);
  });

  it('retains converted PDF bytes for one successful write when Retry is repeated', async () => {
    const document = vi.fn(twoKinds);
    const writePicked = vi.fn<NonNullable<FileSystem['writePicked']>>()
      .mockResolvedValueOnce(fail({ kind: 'failed', message: 'Open elsewhere' }))
      .mockResolvedValue(ok({ path: 'Southridge.pdf' }));
    const { store, log, saved } = make({ pick: 'pdf', document, writePicked });
    const dealId = await dealWith(store);
    const pending = resultValue(await saveMemo(store, dealId));
    expect(pending).toMatchObject({ status: 'pending', error: { message: expect.stringContaining('Open elsewhere') } });
    if (pending.status !== 'pending') throw new Error('Expected a pending save');
    const results = await Promise.all([pending.retry(), pending.retry()]);
    const written = { status: 'saved', file: { path: 'Southridge.pdf' }, open: { pickedFileId: 'p1' } };
    expect(results).toEqual([written, written]);
    expect(document).toHaveBeenCalledTimes(1);
    expect(writePicked.mock.calls).toEqual([['p1', new Uint8Array([2])], ['p1', new Uint8Array([2])]]);
    expect(saved).toHaveLength(1);
    expect(log).toEqual(['dialog', 'model', 'write p1', 'write p1']);
    await expect(openMemo(store, written.open)).resolves.toEqual(ok('opened'));
    expect(log.at(-1)).toBe('open p1');
  });

  it('offers only the original Word format on Save As and keeps it through a canceled pick', async () => {
    const pickSave = vi.fn<NonNullable<FileSystem['pickSave']>>()
      .mockResolvedValueOnce(ok({ id: 'p1', ext: 'docx' }))
      .mockResolvedValueOnce(ok(null))
      .mockResolvedValueOnce(ok({ id: 'p2', ext: 'docx' }));
    const writePicked = vi.fn<NonNullable<FileSystem['writePicked']>>()
      .mockResolvedValueOnce(fail({ kind: 'conflict', message: 'The file changed' }))
      .mockResolvedValue(ok('saved'));
    const { store } = make({ pick: 'docx', document: twoKinds, pickSave, writePicked });
    const dealId = await dealWith(store);
    const first = resultValue(await saveMemo(store, dealId));
    if (first.status !== 'pending') throw new Error('Expected Save As');
    const kept = await first.retry();
    expect(writePicked).toHaveBeenCalledTimes(1);
    if (kept.status !== 'pending') throw new Error('Expected the canceled Save As to retain the memo');
    await expect(kept.retry()).resolves.toEqual({
      status: 'saved', file: 'saved', open: { pickedFileId: 'p2' },
    });
    expect(pickSave.mock.calls.slice(1).map(([, kinds]) => kinds)).toEqual([
      [{ label: 'Word document', ext: 'docx' }],
      [{ label: 'Word document', ext: 'docx' }],
    ]);
    expect(writePicked.mock.calls).toEqual([['p1', new Uint8Array([1])], ['p2', new Uint8Array([1])]]);
  });

  it('returns picked-file refusal and the actual shell Open error', async () => {
    const refusal = fail({ kind: 'rejected', message: 'That file can no longer be opened' });
    const openPicked = vi.fn<NonNullable<FileSystem['openPicked']>>()
      .mockResolvedValueOnce(refusal)
      .mockRejectedValueOnce(new Error('No application is associated with this file'));
    const { store } = make({ pick: 'pdf', document: twoKinds, openPicked });
    await expect(openMemo(store, { pickedFileId: 'retired' })).resolves.toEqual(refusal);
    await expect(openMemo(store, { pickedFileId: 'p1' })).resolves.toMatchObject({
      ok: false, error: { message: 'No application is associated with this file' },
    });
    expect(openPicked.mock.calls).toEqual([['retired'], ['p1']]);
  });

  it('without LibreOffice saves the laid-out document, with the model’s ratings and the records as they stand',
    async () => {
    const { store, saved } = make(); const dealId = await dealWith(store);
    const r = await makeMemo(store, dealId); expect(r).toEqual(ok('saved'));
    expect(saved.map((x) => x.name)).toEqual(['Project Southridge deal memo.fodt']);
    const doc = text(saved[0].bytes);
    expect(doc).toContain('<text:h text:style-name="Title" text:outline-level="1">Project Southridge</text:h>');
    expect(doc).toContain('Yield above the advisor’s figure'); expect(doc).toContain('3 open findings in 3 risks: 1 High, 1 Medium, 1 Low.');
    expect(doc).not.toContain('Made by'); expect(doc).not.toContain('rerun the model');
  });

  it('with LibreOffice opens the save dialog first, offering Word or PDF, then makes the memo and writes the kind picked', async () => {
    const made: string[] = [];
    const { store, saved, log } = make({ pick: 'pdf', document: async (fodt) => { made.push(fodt); return twoKinds(); } });
    const dealId = await dealWith(store);
    expect(await makeMemo(store, dealId)).toEqual(ok('saved'));
    expect(log).toEqual(['dialog', 'model', 'write p1']); expect(made.length).toBe(1);
    expect(saved).toEqual([{ name: 'Project Southridge deal memo', bytes: new Uint8Array([2]), kinds: [{ label: 'Word document', ext: 'docx' }, { label: 'PDF', ext: 'pdf' }] }]);
  });

  it('the button spins while it is made, then says it was saved; a failure says so with Retry, and Retry makes it', async () => {
    let failNext = true;
    const { store, saved } = make({ ai: { memo: async (dealId: string) => (failNext ? fail({ kind: 'unreachable', message: 'down' }) : mockAi({ latency: [0, 0] }).memo!(dealId)) } });
    const dealId = await dealWith(store);
    const run = runMemo(store, dealId); expect(store.get().ui.memoBusy).toEqual([dealId]);
    void runMemo(store, dealId);                                                     // a second press while it is made does nothing
    await run; expect(store.get().ui.memoBusy).toEqual([]);
    const toast = store.get().ui.toasts.at(-1)!; expect(toast.text).toBe('Couldn’t make the deal memo: Intelligence could not be reached'); expect(toast.action?.label).toBe('Retry');
    failNext = false;
    await actOnMemoNotice(store);
    expect(saved.length).toBe(1); expect(store.get().ui.toasts.at(-1)!.text).toBe('Deal memo saved');
  });

  it('the notice offers Open, which opens the file written', async () => {
    const { store, log } = make({ pick: 'docx', document: twoKinds }); const dealId = await dealWith(store);
    await runMemo(store, dealId);
    const toast = store.get().ui.toasts.at(-1)!; expect(toast.text).toBe('Deal memo saved'); expect(toast.action?.label).toBe('Open');
    await actOnMemoNotice(store);
    expect(log).toEqual(['dialog', 'model', 'write p1', 'open p1']);
  });

  it.each(['docx', 'pdf'] as const)('retries the same %s memo after the selected file refuses it', async (pick) => {
    const openMessage = 'Couldn’t save the file · Open elsewhere';
    const otherMessage = 'Couldn’t save the file';
    const document = vi.fn(twoKinds);
    const writePicked = vi.fn<NonNullable<FileSystem['writePicked']>>()
      .mockResolvedValueOnce(fail({ kind: 'failed', message: openMessage }))
      .mockResolvedValueOnce(fail({ kind: 'failed', message: otherMessage }))
      .mockResolvedValueOnce(ok('saved' as const));
    const { store, log, saved } = make({ pick, document, writePicked });
    const dealId = await dealWith(store);

    await runMemo(store, dealId);
    const notice = () => store.get().ui.toasts.at(-1);
    expect(notice()?.text).toBe(openMessage);
    expect(notice()?.action?.label).toBe('Retry');
    expect(saved).toEqual([]);

    await actOnMemoNotice(store);
    expect(notice()?.text).toBe(otherMessage);
    expect(notice()?.action?.label).toBe('Retry');
    await actOnMemoNotice(store);
    expect(notice()?.text).toBe('Deal memo saved');
    expect(notice()?.action?.label).toBe('Open');
    await actOnMemoNotice(store);

    const bytes = new Uint8Array([pick === 'pdf' ? 2 : 1]);
    expect(writePicked.mock.calls).toEqual([['p1', bytes], ['p1', bytes], ['p1', bytes]]);
    expect(document).toHaveBeenCalledTimes(1);
    expect(log).toEqual(['dialog', 'model', 'write p1', 'write p1', 'write p1', 'open p1']);
  });

  it('makes the memo again after conversion fails before there are bytes to save', async () => {
    const document = vi.fn<NonNullable<SpreadsheetCodec['document']>>()
      .mockResolvedValueOnce(fail({ kind: 'failed', message: 'Couldn’t convert the document' }))
      .mockImplementationOnce(twoKinds);
    const { store, log } = make({ pick: 'docx', document });
    const dealId = await dealWith(store);

    await runMemo(store, dealId);
    const notice = () => store.get().ui.toasts.at(-1);
    expect(notice()?.text).toBe('Couldn’t make the deal memo: Couldn’t convert the document');
    expect(log).toEqual(['dialog', 'model']);
    expect(notice()?.action?.label).toBe('Retry');
    await actOnMemoNotice(store);

    expect(notice()?.text).toBe('Deal memo saved');
    expect(document).toHaveBeenCalledTimes(2);
    expect(log).toEqual(['dialog', 'model', 'dialog', 'model', 'write p1']);
  });

  it('keeps refused writes past the toast timeout for each independently generated memo', async () => {
    const openMessage = 'Couldn’t save the file · Open elsewhere';
    const firstWrite = fail({ kind: 'failed', message: openMessage });
    const pickSave = vi.fn<NonNullable<FileSystem['pickSave']>>()
      .mockResolvedValueOnce(ok({ id: 'first', ext: 'docx' }))
      .mockResolvedValueOnce(ok({ id: 'second', ext: 'docx' }));
    const writePicked = vi.fn<NonNullable<FileSystem['writePicked']>>()
      .mockResolvedValueOnce(firstWrite).mockResolvedValueOnce(firstWrite).mockResolvedValue(ok('saved'));
    const document = vi.fn<NonNullable<SpreadsheetCodec['document']>>()
      .mockResolvedValueOnce(ok({ docx: new Uint8Array([1]), pdf: new Uint8Array([2]) }))
      .mockResolvedValueOnce(ok({ docx: new Uint8Array([3]), pdf: new Uint8Array([4]) }));
    const { store } = make({ pick: 'docx', document, pickSave, writePicked });
    const firstDeal = await dealWith(store);
    await store.dispatch(CreateDeal, { name: 'Ridge', folders: [] }, { quiet: true });
    const secondDeal = Object.keys(store.get().deals).find((id) => id !== firstDeal)!;
    await runMemo(store, firstDeal);
    await runMemo(store, secondDeal);
    const notice = () => store.get().ui.toasts.at(-1);
    const firstNotice = notice()?.id;

    store.holdToasts();
    vi.useFakeTimers();
    try {
      store.releaseToasts();
      await vi.advanceTimersByTimeAsync(Store.TOAST_MS + 1);
      expect(notice()?.id).toBe(firstNotice);
      expect(notice()?.action?.label).toBe('Retry');
    } finally {
      vi.useRealTimers();
    }
    const signedOut = vi.spyOn(store, 'readOnly').mockReturnValue('Sign in to make changes');
    try {
      await actOnMemoNotice(store);
      expect(writePicked).toHaveBeenCalledTimes(3);
      expect(notice()?.id).not.toBe(firstNotice);
      expect(notice()?.action?.label).toBe('Retry');
    } finally {
      signedOut.mockRestore();
    }
    await actOnMemoNotice(store);
    expect(notice()?.text).toBe('Deal memo saved');

    const first = new Uint8Array([1]);
    const second = new Uint8Array([3]);
    expect(writePicked.mock.calls).toEqual([
      ['first', first], ['second', second], ['first', first], ['second', second],
    ]);
    expect(pickSave).toHaveBeenCalledTimes(2);
    expect(document).toHaveBeenCalledTimes(2);
  });

  it('keeps the memo when a changed destination requires a fresh choice and the dialog is canceled', async () => {
    const pickSave = vi.fn<NonNullable<FileSystem['pickSave']>>()
      .mockResolvedValueOnce(ok({ id: 'old', ext: 'pdf' }))
      .mockResolvedValueOnce(ok(null))
      .mockResolvedValueOnce(ok({ id: 'new', ext: 'pdf' }));
    const writePicked = vi.fn<NonNullable<FileSystem['writePicked']>>()
      .mockResolvedValueOnce(fail({ kind: 'failed', message: 'Couldn’t save the file · Open elsewhere' }))
      .mockResolvedValueOnce(fail({ kind: 'conflict', message: 'Couldn’t save the file · File changed' }))
      .mockResolvedValueOnce(ok('saved'));
    const document = vi.fn(twoKinds);
    const { store, log } = make({ pick: 'pdf', document, pickSave, writePicked });
    const dealId = await dealWith(store);
    await runMemo(store, dealId);
    const notice = () => store.get().ui.toasts.at(-1);
    await actOnMemoNotice(store);
    expect(notice()?.action?.label).toBe('Save As…');
    const changedNotice = notice()?.id;
    await actOnMemoNotice(store);
    expect(notice()?.id).not.toBe(changedNotice);
    expect(notice()?.action?.label).toBe('Save As…');
    await actOnMemoNotice(store);
    expect(notice()?.text).toBe('Deal memo saved');
    expect(notice()?.action?.label).toBe('Open');
    await actOnMemoNotice(store);

    const pdf = new Uint8Array([2]);
    expect(writePicked.mock.calls).toEqual([['old', pdf], ['old', pdf], ['new', pdf]]);
    expect(pickSave.mock.calls.slice(1).map(([, kinds]) => kinds)).toEqual([[{ label: 'PDF', ext: 'pdf' }],
      [{ label: 'PDF', ext: 'pdf' }]]);
    expect(document).toHaveBeenCalledTimes(1);
    expect(log).toEqual(['dialog', 'model', 'write old', 'write old', 'dialog', 'dialog', 'write new', 'open new']);
  });

  it('a canceled save dialog says nothing, asks nothing of the model and never spins the button', async () => {
    const { store, saved, log } = make({ pick: null, document: twoKinds });
    const dealId = await dealWith(store); const before = store.get().ui.toasts.length; const spun: string[][] = [];
    const off = store.subscribe(() => spun.push(store.get().ui.memoBusy));
    await runMemo(store, dealId); off();
    expect(log).toEqual(['dialog']); expect(saved).toEqual([]); expect(spun.flat()).toEqual([]); expect(store.get().ui.toasts.length).toBe(before);
  });

  it.each([
    ['writePicked', 'Couldn’t save the file: disk gone'],
    ['pickSave', 'Couldn’t make the deal memo: dialog gone'],
  ] as const)('shows the rejected %s’s own text', async (which, shown) => {
    const thrown = (what: string) => async (): Promise<never> => { throw new Error(what); };
    const reject = which === 'writePicked' ? { writePicked: thrown('disk gone') } : { pickSave: thrown('dialog gone') };
    const { store } = make({ pick: 'docx', document: twoKinds, ...reject });
    const dealId = await dealWith(store);
    await runMemo(store, dealId);
    expect(store.get().ui.toasts.at(-1)?.text).toBe(shown);
  });

  it('shows the own text of a memo that rejects before it is saved', async () => {
    const ai = { memo: async (): Promise<never> => { throw new Error('model gone'); } };
    const { store } = make({ pick: 'docx', document: twoKinds, ai });
    const dealId = await dealWith(store);
    await runMemo(store, dealId);
    expect(store.get().ui.toasts.at(-1)?.text).toBe('Couldn’t make the deal memo: model gone');
  });
});

it('groups equivalent workstreams and rates them alike in the browser memo stand-in', async () => {
  const { store } = make();
  const dealId = await dealWith(store);
  await store.dispatch(CreateFinding, { dealId, title: 'Security review', workstream: 'légal' }, { quiet: true });
  const findings = Object.values(store.get().findings);
  const legal = findings.filter((finding) => ['Legal', 'légal'].includes(finding.workstream));
  const memo = await store.services.ai.memo!(dealId);
  expect(memo.ok && memo.value.risks?.some((group) =>
    group.findings.length === 2 && legal.every((finding) => group.findings.includes(finding.id)))).toBe(true);
  expect(memo.ok && legal.map((finding) => memo.value.ratings[finding.id])).toEqual(['Medium', 'Medium']);
});
