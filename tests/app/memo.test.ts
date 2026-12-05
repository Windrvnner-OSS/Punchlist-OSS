import { expect, it, vi } from 'vitest';
import { MakeDealMemo } from '../../src/app/actions/dealMemo';
import { DeleteDeal } from '../../src/app/commands/deals';
import { MEMO_RUNNING } from '../../src/app/memo';
import { fail, ok } from '../../src/domain/result';
import { deferred } from '../fixtures/deferred';
import { emptyDeal, make } from './dealKit';

async function setup() {
  const docx = new Uint8Array([1]);
  const pdf = new Uint8Array([2]);
  const checkPath = vi.fn(async () => ok({ stamp: '' }));
  const writePath = vi.fn(async (path: string, _bytes: Uint8Array) => ok({ path }));
  const document = vi.fn(async () => ok({ docx, pdf }));
  const made = make({ fs: { checkPath, writePath }, document });
  const { store } = made;
  const dealId = await emptyDeal(made);
  const summary = { summary: ['The project has one key risk.'], ratings: {} };
  const memo = vi.fn(async () => ok(summary));
  store.services.ai.memo = memo;
  return { store, dealId, docx, pdf, checkPath, writePath, document, memo, summary };
}

it.each(['docx', 'pdf'] as const)('checks and writes converted %s bytes', async (format) => {
  const made = await setup();
  const to = `/memo.${format}`;
  expect(await MakeDealMemo.run(made.store, { dealId: made.dealId, to })).toEqual(ok({ path: to, format }));
  expect(made.checkPath).toHaveBeenCalledWith(to, { replace: false });
  expect(made.checkPath.mock.invocationCallOrder[0]).toBeLessThan(made.memo.mock.invocationCallOrder[0]);
  expect(made.writePath).toHaveBeenCalledWith(to, made[format], { replace: false, stamp: '' });
});

it('does no generation when the extension or destination is refused', async () => {
  const { store, dealId, memo, checkPath, writePath } = await setup();
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.txt' })).toMatchObject({ ok: false });
  checkPath.mockImplementationOnce(async () => fail({ kind: 'conflict', message: 'Already exists' }));
  expect(await MakeDealMemo.run(store, { dealId, to: '/memo.pdf' }))
    .toMatchObject({ ok: false, error: { kind: 'conflict' } });
  expect(memo).not.toHaveBeenCalled();
  expect(writePath).not.toHaveBeenCalled();
});

it('retains converted bytes for a retry at the same path', async () => {
  const { store, dealId, memo, document, writePath } = await setup();
  const input = { dealId, to: '/memo.pdf' };
  writePath.mockImplementationOnce(async () => fail({ kind: 'failed', message: 'Write failed' }));
  expect(await MakeDealMemo.run(store, input)).toMatchObject({ ok: false, error: { message: 'Write failed' } });
  expect(await MakeDealMemo.run(store, input)).toEqual(ok({ path: input.to, format: 'pdf' }));
  expect(memo).toHaveBeenCalledTimes(1);
  expect(document).toHaveBeenCalledTimes(1);
  expect(writePath.mock.calls[0][1]).toBe(writePath.mock.calls[1][1]);
});

it('keeps the retained bytes when another destination is refused in between', async () => {
  const { store, dealId, memo, checkPath, writePath } = await setup();
  const input = { dealId, to: '/memo.pdf' };
  writePath.mockImplementationOnce(async () => fail({ kind: 'failed', message: 'Write failed' }));
  await MakeDealMemo.run(store, input);
  checkPath.mockImplementationOnce(async () => fail({ kind: 'notFound', message: 'No such folder' }));
  expect(await MakeDealMemo.run(store, { dealId, to: '/missing/memo.pdf' })).toMatchObject({ ok: false });
  expect(await MakeDealMemo.run(store, input)).toEqual(ok({ path: input.to, format: 'pdf' }));
  expect(memo).toHaveBeenCalledTimes(1);
  expect(writePath).toHaveBeenCalledTimes(2);
});

it('does not replace a destination that changed while the memo was made', async () => {
  const { store, dealId, writePath, checkPath } = await setup();
  checkPath.mockImplementationOnce(async () => ok({ stamp: 'before' }));
  await MakeDealMemo.run(store, { dealId, to: '/memo.pdf', replace: true });
  expect(writePath).toHaveBeenCalledWith('/memo.pdf', expect.anything(), { replace: true, stamp: 'before' });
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
