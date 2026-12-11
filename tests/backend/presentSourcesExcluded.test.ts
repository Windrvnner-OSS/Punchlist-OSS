// @vitest-environment node
import { expect, it } from 'vitest';
import { excludedSources } from '../../src/backend/checklistLosses';
import {
  confirmPrepared, extendPreparation, preparedHandles, prepareSources, sourceKey,
} from '../../src/backend/presentSources';

const departed = { dealId: 'd1', rec: { docId: 'gone' }, file: 'gone-file', listing: 'Gone.pdf\n' };
const surviving = {
  dealId: 'd1', rec: { docId: 'here' }, file: 'here-file',
  listing: "vdr/Budget $'000 and US$$ fees $` $&.xlsx",
};
const departure = { docId: 'gone', reason: "Gone.pdf left this PC's copy." };

function projectedUploadLoss() {
  const excluded = { dealId: 'd1', rec: { docId: 'bad' }, file: 'bad-file', listing: 'Rejected.pdf\n' };
  const key = sourceKey('d1', 'bad');
  const reason = new Error('Could not read  pages\nInvalid format');
  const loss = { kind: 'upload' as const, name: 'Rejected.pdf', reason };
  const part = {
    text: 'Family: bad and here',
    project: (gone: ReadonlySet<string>) => gone.has(key) ? 'Family: here' : 'Family: bad and here',
  };
  const listing = excluded.listing + departed.listing + surviving.listing;
  const view = excludedSources(new Map([[key, [loss]]]), [key]);
  const preparation = prepareSources([excluded, departed, surviving], listing, [part], view);
  const input = { files: [excluded.file, departed.file, surviving.file], preparation, prompt: listing + part.text };
  const handles = () => preparedHandles(['bad', 'gone', 'here'], preparation, ({ rec }) => rec.docId);
  return { input, preparation, loss, key, handles };
}

it('does not project an upload-excluded handle after live confirmation', async () => {
  const { input, preparation, handles } = projectedUploadLoss();
  const missing: string[] = [];
  const checked = await confirmPrepared(input, async () => ({
    present: ['bad', 'here'], missing: [departure],
  }), ({ rec }) => missing.push(rec.docId));
  expect(checked.files).toEqual([surviving.file]);
  expect(checked.prompt).toBe(surviving.listing + 'Family: here');
  expect(handles()).toEqual(['here']);
  expect(missing).toEqual(['gone']);
  expect([...preparation.missing.keys()]).toEqual(['d1/gone']);
});

it('retains rejected upload snapshot across two confirmations', async () => {
  const { input, preparation, loss, key, handles } = projectedUploadLoss();
  const missing: string[] = [];
  const note = ({ rec }: { rec: { docId: string } }) => missing.push(rec.docId);
  const first = await confirmPrepared(input, async () => ({
    present: ['bad', 'gone', 'here'], missing: [],
  }), note);
  expect(first.files).toEqual([departed.file, surviving.file]);
  expect(preparation.excluded?.get(key)?.[0]).toBe(loss);
  expect(preparation.missing.size).toBe(0);
  const second = await confirmPrepared(input, async () => ({
    present: ['here'], missing: [departure],
  }), note);
  expect(preparation.excluded?.get(key)?.[0]).toBe(loss);
  expect([...preparation.missing]).toEqual([['d1/gone', departure.reason]]);
  expect(missing).toEqual(['gone']);
  expect(second.files).toEqual([surviving.file]);
  expect(second.prompt).toBe(surviving.listing + 'Family: here');
  expect(handles()).toEqual(['here']);
});

it('projects upload exclusions even without a live presence checker', async () => {
  const { input, preparation, handles } = projectedUploadLoss();
  const missing: string[] = [];
  const checked = await confirmPrepared(input, undefined, ({ rec }) => missing.push(rec.docId));
  expect(checked.files).toEqual([departed.file, surviving.file]);
  expect(checked.prompt).toBe(departed.listing + surviving.listing + 'Family: here');
  expect(handles()).toEqual(['gone', 'here']);
  expect(missing).toEqual([]);
  expect(preparation.missing.size).toBe(0);
});

it('clears a recovered live loss without clearing the upload exclusion', async () => {
  const { input, preparation, loss, key } = projectedUploadLoss();
  const first = await confirmPrepared(input, async () => ({
    present: ['here'], missing: [departure],
  }), () => {});
  expect(first.files).toEqual([surviving.file]);
  expect(preparation.missing.get('d1/gone')).toBe(departure.reason);
  const second = await confirmPrepared(input, async () => ({
    present: ['gone', 'here'], missing: [],
  }), () => {});
  expect(second.files).toEqual([departed.file, surviving.file]);
  expect(preparation.missing.size).toBe(0);
  expect(preparation.excluded?.get(key)?.[0]).toBe(loss);
});

it('does not confirm a cached attachment that is excluded during presence checking', async () => {
  const { input, loss, key } = projectedUploadLoss();
  const [cached, , current] = input.preparation.sources;
  const ledger = new Map<string, [typeof loss]>();
  const preparation = prepareSources([cached, current], '', [], excludedSources(ledger, [key]));
  const checked = await confirmPrepared({
    prompt: '', files: [cached.file!, current.file!], preparation,
  }, async (_, ids) => {
    expect(ids).toEqual(['bad', 'here']);
    ledger.set(key, [loss]);
    return { present: [...ids], missing: [] };
  }, () => {});
  expect(checked.files).toEqual([surviving.file]);
  expect(preparation.missing.size).toBe(0);
});

it('does not confirm or accept a carried source rejected since the last tier', async () => {
  const { input, loss, key } = projectedUploadLoss();
  const [carried, , current] = input.preparation.sources;
  const view = excludedSources(new Map([[key, [loss]]]), ['d1/here']);
  const preparation = prepareSources([current], '', [], view);
  extendPreparation(preparation, [{ dealId: carried.dealId, rec: carried.rec }], []);
  await confirmPrepared({ prompt: '', files: [surviving.file], preparation }, async (_, ids) => {
    expect(ids).toEqual(['here']);
    return { present: [...ids], missing: [] };
  }, () => {});
  expect(preparedHandles(['bad', 'here'], preparation, ({ rec }) => rec.docId)).toEqual(['here']);
  expect(preparation.missing.size).toBe(0);
});

it('refuses an evidence dispatch when its only cached file was upload-excluded', async () => {
  const { input, loss } = projectedUploadLoss();
  const preparation = prepareSources(input.preparation.sources.slice(0, 1), '', [], input.preparation.excluded);
  await expect(confirmPrepared(
    { preparation, prompt: '', files: input.files.slice(0, 1) },
    async (_, ids) => ({ present: [...ids], missing: [] }), () => {},
  )).rejects.toBe(loss.reason);
  expect(preparation.missing.size).toBe(0);
});

it.each([false, true])('keeps every cause when no evidence remains (live missing: %s)', async (liveMissing) => {
  const sources = [
    { dealId: 'd1', rec: { docId: 'permit' }, file: 'permit-file' },
    { dealId: 'd1', rec: { docId: 'lease' }, file: 'lease-file' },
  ];
  const permit = Object.assign(new Error('Bad  format\nPage 2'), { provider: 'stand-in', model: 'standard' });
  const lease = Object.assign(new Error('File too large\n  Limit exceeded'), { provider: 'test', model: 'thorough' });
  const excluded = excludedSources(new Map([
    ['d1/permit', [{ kind: 'upload', name: 'Permit.pdf', reason: permit }]],
    ['d1/lease', [{ kind: 'upload', name: 'Lease.pdf', reason: lease }]],
  ]), ['d1/permit', 'd1/lease']);
  if (liveMissing) sources.push(departed);
  const input = {
    prompt: 'Check the evidence',
    files: sources.map(({ file }) => file),
    preparation: prepareSources(sources, '', [], excluded),
  };
  const request = confirmPrepared(input, async () => ({ present: [], missing: [departure] }), () => {});
  await expect(request).rejects.toThrow('Permit.pdf: stand-in (standard): Bad  format\nPage 2');
  await expect(request).rejects.toThrow('Lease.pdf: test (thorough): File too large\n  Limit exceeded');
  await expect(request).rejects.toMatchObject({ errors: [permit, lease] });
  if (liveMissing) {
    await expect(request).rejects.toThrow(departure.reason);
    await expect(request).rejects.toMatchObject({ code: 'source-gone', allGone: true, retryable: false });
  }
});
