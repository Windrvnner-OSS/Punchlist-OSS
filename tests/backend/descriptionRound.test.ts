import { expect, it, vi } from 'vitest';
import { describeQueue, descriptionClaim, type DescriptionPort } from '../../src/backend/descriptionRound';
import { doc } from './reviewKit';

it('reads and writes one set of claims for each four-document batch across 120 descriptions', async () => {
  const records = Array.from({ length: 120 }, (_, index) => ({ ...doc(index + 1, `File ${index}.pdf`),
    summary: undefined }));
  const keys = records.map(({ docId }) => descriptionClaim(docId));
  const elsewhere = keys[0];
  const batches = Array.from({ length: 30 }, (_, index) => keys.slice(index * 4, index * 4 + 4));
  const wanted = batches.map((batch) => ['d1', batch]);
  const local = batches.map((batch) => ['d1', batch.filter((key) => key !== elsewhere)]);
  const port = {
    records: () => records, shared: () => true, attempt: () => undefined, ready: () => true,
    missing: () => false, claimedElsewhere: vi.fn(async () => new Map([[elsewhere, 'another PC']])),
    claim: vi.fn(async () => {}), release: vi.fn(async () => {}), review: vi.fn(async () => undefined),
    describe: () => {}, missed: () => {}, unreachable: () => false, keptFailure: () => {},
  } satisfies DescriptionPort;
  await expect(describeQueue(port, 'd1', records.map(({ docId }) => docId), () => {})).resolves.toBe(true);
  expect(port.claimedElsewhere.mock.calls).toEqual(wanted);
  expect(port.claim.mock.calls).toEqual(local);
  expect(port.release.mock.calls).toEqual(local);
  expect(port.review).toHaveBeenCalledTimes(records.length - 1);
});
