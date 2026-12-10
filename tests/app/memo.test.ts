import { expect, it, vi } from 'vitest';
import { MakeDealMemo } from '../../src/app/actions/dealMemo';
import { CreateFinding } from '../../src/app/commands/findings';
import { DeleteDeal } from '../../src/app/commands/deals';
import { MEMO_RUNNING, MEMO_STOPPED } from '../../src/app/memo';
import { callSignal } from '../../src/backend/signInToken';
import type { SpreadsheetCodec } from '../../src/ports';
import { fail, ok } from '../../src/domain/result';
import { deferred } from '../fixtures/deferred';
import { emptyDeal, make } from './dealKit';

async function setup() {
  const docx = new Uint8Array([1]);
  const pdf = new Uint8Array([2]);
  const checkPath = vi.fn(async (_path: string) => ok(undefined));
  const writePath = vi.fn(async (path: string, _bytes: Uint8Array) => ok({ path }));
  const document = vi.fn(async (_input: Parameters<NonNullable<SpreadsheetCodec['document']>>[0]) => ok({ docx, pdf }));
  const made = make({ fs: { checkPath, writePath }, document });
  const { store } = made;
  const dealId = await emptyDeal(made);
  const summary = { summary: ['The project has one key risk.'], ratings: {} };
  const memo = vi.fn(async () => ok(summary));
  store.services.ai.memo = memo;
  return { store, dealId, docx, pdf, checkPath, writePath, document, memo, summary };
}

const files = (to: string) => [{ path: `${to}.docx`, format: 'docx' }, { path: `${to}.pdf`, format: 'pdf' }];

it.each(['docx', 'pdf'] as const)('checks both destinations, then writes both formats from %s', async (format) => {
  const made = await setup();
  const to = `/memo.${format}`;
  expect(await MakeDealMemo.run(made.store, { dealId: made.dealId, to })).toEqual(ok({ files: files('/memo') }));
  expect(made.checkPath.mock.calls.map(([path]) => path)).toEqual(['/memo.docx', '/memo.pdf']);
  expect(made.checkPath.mock.invocationCallOrder[1]).toBeLessThan(made.memo.mock.invocationCallOrder[0]);
  expect(made.writePath).toHaveBeenNthCalledWith(1, '/memo.docx', made.docx);
  expect(made.writePath).toHaveBeenNthCalledWith(2, '/memo.pdf', made.pdf);
  expect(made.document).toHaveBeenCalledTimes(1);
});

it.each(['/memo.txt', '/memo'])('does no generation for the destination %s', async (to) => {
  const { store, dealId, memo, checkPath, writePath } = await setup();
  expect(await MakeDealMemo.run(store, { dealId, to })).toMatchObject({ ok: false, error: { kind: 'invalid' } });
  expect(checkPath).not.toHaveBeenCalled();
  expect(memo).not.toHaveBeenCalled();
  expect(writePath).not.toHaveBeenCalled();
});

it.each(['/memo.docx', '/memo.pdf'])('does no generation when the destination %s is refused', async (refused) => {
  const { store, dealId, memo, checkPath, writePath } = await setup();
  checkPath.mockImplementation(async (path: string) =>
    path === refused ? fail({ kind: 'conflict', message: 'Already exists' }) : ok(undefined));
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.pdf' }))
    .toMatchObject({ ok: false, error: { kind: 'conflict' } });
  expect(memo).not.toHaveBeenCalled();
  expect(writePath).not.toHaveBeenCalled();
});

it('names the saved Word file when the PDF write fails and retries only the PDF without new model work', async () => {
  const { store, dealId, memo, document, checkPath, writePath, pdf } = await setup();
  const input = { dealId, to: '/memo.pdf' };
  writePath.mockImplementationOnce(async (path: string) => ok({ path }));
  writePath.mockImplementationOnce(async () => fail({ kind: 'failed', message: 'Write failed' }));
  const first = await MakeDealMemo.run(store, input);
  expect(first).toMatchObject({ ok: false, error: { kind: 'failed' } });
  expect(!first.ok && first.error.message).toContain('Write failed');
  expect(!first.ok && first.error.message).toContain('/memo.docx');
  checkPath.mockClear();
  writePath.mockClear();
  expect(await MakeDealMemo.run(store, input)).toEqual(ok({ files: files('/memo') }));
  expect(checkPath.mock.calls.map(([path]) => path)).toEqual(['/memo.pdf']);
  expect(writePath.mock.calls).toEqual([['/memo.pdf', pdf]]);
  expect(memo).toHaveBeenCalledTimes(1);
  expect(document).toHaveBeenCalledTimes(1);
});

it('keeps the saved file and the bytes when the unsaved destination is refused on retry', async () => {
  const { store, dealId, memo, checkPath, writePath, pdf } = await setup();
  writePath.mockImplementationOnce(async (path: string) => ok({ path }));
  writePath.mockImplementationOnce(async () => fail({ kind: 'failed', message: 'Write failed' }));
  await MakeDealMemo.run(store, { dealId, to: '/memo.pdf' });
  checkPath.mockImplementationOnce(async () => fail({ kind: 'conflict', message: 'Already exists' }));
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.pdf' })).toMatchObject({ ok: false });
  writePath.mockClear();
  // the opposite extension names the same destination, so the retained bytes are reused
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.DOCX' })).toEqual(ok({ files: files('/memo') }));
  expect(writePath.mock.calls).toEqual([['/memo.pdf', pdf]]);
  expect(memo).toHaveBeenCalledTimes(1);
});

it('retries both files when the Word write failed and nothing was saved', async () => {
  const { store, dealId, memo, writePath, docx, pdf } = await setup();
  const input = { dealId, to: '/memo.docx' };
  writePath.mockImplementationOnce(async () => fail({ kind: 'failed', message: 'Write failed' }));
  expect(await MakeDealMemo.run(store, input)).toMatchObject({ ok: false, error: { message: 'Write failed' } });
  expect(writePath).toHaveBeenCalledTimes(1);
  writePath.mockClear();
  expect(await MakeDealMemo.run(store, input)).toEqual(ok({ files: files('/memo') }));
  expect(writePath.mock.calls).toEqual([['/memo.docx', docx], ['/memo.pdf', pdf]]);
  expect(memo).toHaveBeenCalledTimes(1);
});

it('keeps the retained bytes when another destination is refused in between', async () => {
  const { store, dealId, memo, checkPath, writePath } = await setup();
  const input = { dealId, to: '/memo.pdf' };
  writePath.mockImplementationOnce(async () => fail({ kind: 'failed', message: 'Write failed' }));
  await MakeDealMemo.run(store, input);
  checkPath.mockImplementationOnce(async () => fail({ kind: 'notFound', message: 'No such folder' }));
  expect(await MakeDealMemo.run(store, { dealId, to: '/missing/memo.pdf' })).toMatchObject({ ok: false });
  expect(await MakeDealMemo.run(store, input)).toEqual(ok({ files: files('/memo') }));
  expect(memo).toHaveBeenCalledTimes(1);
});

it('generates again for a different destination after a failed write', async () => {
  const { store, dealId, memo, writePath } = await setup();
  writePath.mockImplementationOnce(async () => fail({ kind: 'failed', message: 'Write failed' }));
  await MakeDealMemo.run(store, { dealId, to: '/memo.pdf' });
  expect(await MakeDealMemo.run(store, { dealId, to: '/other.pdf' })).toEqual(ok({ files: files('/other') }));
  expect(memo).toHaveBeenCalledTimes(2);
});

it('keeps busy state during generation and refuses a second memo for the deal', async () => {
  const { store, dealId, memo, summary } = await setup();
  const entered = deferred<void>();
  const response = deferred<ReturnType<typeof ok<typeof summary>>>();
  memo.mockImplementationOnce(() => {
    entered.resolve();
    return response.promise;
  });
  const first = MakeDealMemo.run(store, { dealId, to: '/memo.pdf' });
  await Promise.race([entered.promise, first]);
  expect(store.get().ui.memoBusy).toContain(dealId);
  expect(await MakeDealMemo.run(store, { dealId, to: '/other.docx' }))
    .toMatchObject({ ok: false, error: { message: MEMO_RUNNING } });
  response.resolve(ok(summary));
  expect((await first).ok).toBe(true);
  expect(store.get().ui.memoBusy).not.toContain(dealId);
});

it('does not write after a summary failure or a deletion during the summary', async () => {
  const { store, dealId, memo, summary, writePath } = await setup();
  const input = { dealId, to: '/memo.docx' };
  memo.mockImplementationOnce(async () => fail({ kind: 'failed', message: 'Summary failed' }));
  expect(await MakeDealMemo.run(store, input)).toMatchObject({ ok: false, error: { message: 'Summary failed' } });
  memo.mockImplementationOnce(async () => {
    const typedName = store.get().deals[dealId].name;
    expect((await store.dispatch(DeleteDeal, { dealId, typedName }, { quiet: true })).ok).toBe(true);
    return ok(summary);
  });
  expect(await MakeDealMemo.run(store, input)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(writePath).not.toHaveBeenCalled();
});

it('refuses the stand-in without a document converter', async () => {
  const { store, dealId, memo } = await setup();
  store.services.sheets.document = undefined;
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.docx' }))
    .toMatchObject({ ok: false, error: { message: 'The deal memo cannot be made here' } });
  expect(memo).not.toHaveBeenCalled();
});

// #2009: an interrupt reaches the run as the connection's signal; a run that never settles must not hold the guard.
it('stops a memo whose model call never settles when the connection closes, and frees the deal', async () => {
  const { store, dealId, memo, summary } = await setup();
  const entered = deferred<void>();
  memo.mockImplementationOnce(() => {
    entered.resolve();
    return new Promise(() => undefined);
  });
  const connection = new AbortController();
  const first = MakeDealMemo.run(store, { dealId, to: '/memo.pdf' }, 'hosted', connection.signal);
  await entered.promise;
  connection.abort();
  expect(await first).toMatchObject({ ok: false, error: { kind: 'rejected', message: MEMO_STOPPED } });
  expect(store.get().ui.memoBusy).not.toContain(dealId);
  memo.mockImplementationOnce(async () => ok(summary));
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.pdf' })).toMatchObject({ ok: true });
});

it('writes nothing for a memo stopped while its model call was still running', async () => {
  const { store, dealId, memo, summary, document, writePath } = await setup();
  const response = deferred<ReturnType<typeof ok<typeof summary>>>();
  memo.mockImplementationOnce(() => response.promise);
  const connection = new AbortController();
  const first = MakeDealMemo.run(store, { dealId, to: '/memo.pdf' }, 'hosted', connection.signal);
  await vi.waitFor(() => expect(memo).toHaveBeenCalled());
  connection.abort();
  await first;
  response.resolve(ok(summary));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(document).not.toHaveBeenCalled();
  expect(writePath).not.toHaveBeenCalled();
});

it('does not start a memo for a connection that already closed', async () => {
  const { store, dealId, memo } = await setup();
  const connection = new AbortController();
  connection.abort(new Error('The connection closed'));
  // #2009: a stoppable action whose caller already stopped is not admitted: the stopped failure with the real reason
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.pdf' }, 'hosted', connection.signal))
    .toEqual({ ok: false, error: { kind: 'failed', reason: 'stopped', message: 'The connection closed' } });
  expect(memo).not.toHaveBeenCalled();
});

it('does not let a stopped run touch the retry record of the run that replaced it', async () => {
  const { store, dealId, memo, summary, writePath } = await setup();
  const late = deferred<ReturnType<typeof ok<typeof summary>>>();
  memo.mockImplementationOnce(() => late.promise);
  const connection = new AbortController();
  const stopped = MakeDealMemo.run(store, { dealId, to: '/old.pdf' }, 'hosted', connection.signal);
  await vi.waitFor(() => expect(memo).toHaveBeenCalled());
  connection.abort();
  await stopped;
  writePath.mockImplementationOnce(async () => fail({ kind: 'failed', message: 'Write failed' }));
  await MakeDealMemo.run(store, { dealId, to: '/new.pdf' });
  late.resolve(ok(summary));
  await new Promise((resolve) => setTimeout(resolve, 20));
  writePath.mockClear();
  // the new run's retained bytes survive: the retry writes without asking the model again
  expect(await MakeDealMemo.run(store, { dealId, to: '/new.pdf' })).toMatchObject({ ok: true });
  expect(memo).toHaveBeenCalledTimes(2);
  expect(writePath).toHaveBeenCalledTimes(2);
});

it('stops a memo whose destination check never settles, and leaves the retry record alone', async () => {
  const { store, dealId, memo, checkPath } = await setup();
  checkPath.mockImplementationOnce(() => new Promise(() => undefined));
  const connection = new AbortController();
  const first = MakeDealMemo.run(store, { dealId, to: '/memo.pdf' }, 'hosted', connection.signal);
  await vi.waitFor(() => expect(checkPath).toHaveBeenCalled());
  connection.abort();
  expect(await first).toMatchObject({ ok: false, error: { message: MEMO_STOPPED } });
  expect(store.get().ui.memoBusy).not.toContain(dealId);
  expect(memo).not.toHaveBeenCalled();
});

it('does not ask the model once stopped while the deal was still loading', async () => {
  const { store, dealId, memo } = await setup();
  const loading = deferred<void>();
  const entered = deferred<void>();
  const load = store.loadDeal.bind(store);
  vi.spyOn(store, 'loadDeal').mockImplementation(async (...args) => {
    entered.resolve();
    await loading.promise;
    return load(...args);
  });
  const connection = new AbortController();
  const first = MakeDealMemo.run(store, { dealId, to: '/memo.pdf' }, 'hosted', connection.signal);
  await entered.promise;
  connection.abort();
  expect(await first).toMatchObject({ ok: false, error: { message: MEMO_STOPPED } });
  loading.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(memo).not.toHaveBeenCalled();
});

it('lets a write in flight finish before freeing the deal, then stops before the next file', async () => {
  const { store, dealId, memo, writePath, pdf } = await setup();
  const slow = deferred<ReturnType<typeof ok<{ path: string }>>>();
  writePath.mockImplementationOnce(() => slow.promise);
  const connection = new AbortController();
  const input = { dealId, to: '/memo.pdf' };
  const first = MakeDealMemo.run(store, input, 'hosted', connection.signal);
  await vi.waitFor(() => expect(writePath).toHaveBeenCalledTimes(1));
  connection.abort();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // the deal stays busy while the write is in flight, so a new run cannot start alongside it
  expect(await MakeDealMemo.run(store, input)).toMatchObject({ error: { message: MEMO_RUNNING } });
  expect(writePath).toHaveBeenCalledTimes(1);
  slow.resolve(ok({ path: '/memo.docx' }));
  expect(await first).toMatchObject({ ok: false, error: { message: MEMO_STOPPED } });
  expect(writePath).toHaveBeenCalledTimes(1);
  expect(store.get().ui.memoBusy).not.toContain(dealId);
  writePath.mockClear();
  // the retained bytes finish the job with no new model work
  expect(await MakeDealMemo.run(store, input)).toMatchObject({ ok: true });
  expect(writePath.mock.calls).toEqual([['/memo.pdf', pdf]]);
  expect(memo).toHaveBeenCalledTimes(1);
});

it('stops a memo whose connection closes during the first destination check', async () => {
  const { store, dealId, checkPath } = await setup();
  const connection = new AbortController();
  checkPath.mockImplementationOnce(() => {
    connection.abort();
    return new Promise(() => undefined);
  });
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.pdf' }, 'hosted', connection.signal))
    .toMatchObject({ ok: false, error: { message: MEMO_STOPPED } });
  expect(store.get().ui.memoBusy).not.toContain(dealId);
});

it('hands the stop to the model calls it makes, so a call in flight ends with the memo', async () => {
  const { store, dealId, memo } = await setup();
  let modelCall: AbortSignal | undefined;
  memo.mockImplementationOnce(() => {
    modelCall = callSignal(60_000);
    return new Promise(() => undefined);
  });
  const connection = new AbortController();
  const first = MakeDealMemo.run(store, { dealId, to: '/memo.pdf' }, 'hosted', connection.signal);
  await vi.waitFor(() => expect(modelCall).toBeDefined());
  expect(modelCall?.aborted).toBe(false);
  connection.abort();
  await first;
  expect(modelCall?.aborted).toBe(true);
});

it.each(['High', 'Low'] as const)('does not export departed finding sources for a %s risk', async (rating) => {
  const { store, dealId, document, summary } = await setup();
  const created = await store.dispatch(CreateFinding, {
    dealId, title: 'Risk title', workstream: 'Legal', origin: 'chat', body: ['Departed evidence. [^1]'],
    sources: [{ docId: 'missing', doc: 'Missing', loc: 'p. 1' }],
  });
  expect(created.ok).toBe(true);
  const id = Object.keys(store.get().findings)[0];
  let present = true;
  store.services.docs.confirmPresent = async (_, ids) => present
    ? { present: [...ids], missing: [] }
    : { present: [], missing: [{ docId: 'missing', reason: 'Missing left this PC’s copy.' }] };
  store.services.ai.memo = async () => {
    present = false;
    return ok({
      ...summary, ratings: { [id]: rating }, risks: [{ title: 'Risk title', findings: [id], body: [], sources: [] }],
    });
  };
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.docx' })).toMatchObject({ ok: true });
  const output = JSON.stringify(document.mock.calls[0][0]);
  expect(output).toContain('Risk title');
  expect(output).not.toContain('Missing');
  expect(output).toContain('Departed evidence.');
  expect(output).not.toContain('[^1]');
});

it('reports an unwritable memo character before converting or saving either output', async () => {
  const { store, dealId, summary, document, writePath } = await setup();
  summary.summary = ['First\u000bsecond'];
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.pdf' })).toMatchObject({
    ok: false,
    error: { kind: 'rejected', message: expect.stringContaining('Summary paragraph 1 contains U+000B') },
  });
  expect(document).not.toHaveBeenCalled();
  expect(writePath).not.toHaveBeenCalled();
});

it('risk write-up renumbers after losing the first source at the app memo boundary', async () => {
  const { store, dealId, document, summary } = await setup();
  const sources = [
    { doc: 'Departed.pdf', docId: 'a', loc: 'p. 1' },
    { doc: 'Retained.pdf', docId: 'b', loc: 'p. 2' },
  ];
  expect(await store.dispatch(CreateFinding, {
    dealId, title: 'Risk title', workstream: 'Legal', body: ['Original prose.'], sources,
  })).toMatchObject({ ok: true });
  const id = Object.keys(store.get().findings)[0];
  const risk = { title: 'Risk title', findings: [id], body: ['Fitted risk prose. [^2]'], sources };
  store.services.ai.memo = async () => ok({ ...summary, ratings: { [id]: 'High' }, risks: [risk] });
  store.services.docs.confirmPresent = async () => ({
    present: ['b'], missing: [{ docId: 'a', reason: 'Departed' }],
  });
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.docx' })).toMatchObject({ ok: true });
  const output = JSON.stringify(document.mock.calls[0][0]);
  expect(output).toContain('Fitted risk prose.');
  expect(output).toContain('Retained, p. 2');
  expect(output).not.toContain('Departed');
  expect(output).not.toContain('[^');
  expect(risk.body).toEqual(['Fitted risk prose. [^2]']);
  expect(store.get().findings[id].sources).toEqual(sources);
});
