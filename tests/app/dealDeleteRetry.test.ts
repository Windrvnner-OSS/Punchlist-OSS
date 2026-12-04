// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { confirmDeleteDeal, openDeleteDeal } from '../../src/app/dealSetup';
import { fail, resultValue } from '../../src/domain/result';
import { pc } from './pcs';

async function fixture() {
  const { store, repo } = pc('Delete retry', 'reviewer');
  await store.boot();
  resultValue(await store.dispatch(CreateDeal, { name: 'Lucerne', folders: [] }));
  const [deal] = Object.values(store.get().deals);
  await openDeleteDeal(store, deal.id);
  const typed = '  Project   Lucerne  ';
  store.ui((ui) => ({ deleteDeal: { ...ui.deleteDeal!, typed } }));
  return { store, repo, deal, typed };
}

it.each(['typeName', 'approve'] as const)('restarts confirmation after a repository failure at %s', async (stage) => {
  const { store, repo, deal, typed } = await fixture();
  const dialog = () => store.get().ui.deleteDeal!;
  const typeName = { kind: 'typeName', name: typed } as const;
  const approve = { kind: 'approve' } as const;
  if (stage === 'approve') await confirmDeleteDeal(store, dialog().receipt!, typeName);

  const consumed = dialog().receipt;
  const message = 'The deal folder could not be reached';
  vi.spyOn(repo, 'checkLocalSeen').mockResolvedValueOnce(fail({ kind: 'unreachable', message }));
  const transaction = vi.spyOn(repo, 'transaction');

  await confirmDeleteDeal(store, consumed!, stage === 'approve' ? approve : typeName);
  expect(dialog()).toMatchObject({ typed, error: message, receipt: expect.any(String) });
  expect(dialog().sure).toBeFalsy();
  expect(dialog().receipt).not.toBe(consumed);
  expect(store.get().deals[deal.id]).toBeDefined();

  await confirmDeleteDeal(store, dialog().receipt!, typeName);
  expect(dialog()).toMatchObject({ sure: true, error: '' });
  const finalReceipt = dialog().receipt!;
  await expect(confirmDeleteDeal(store, finalReceipt, approve)).resolves.toBe(true);
  await expect(confirmDeleteDeal(store, finalReceipt, approve)).resolves.toBe(false);
  expect(store.get().deals[deal.id]).toBeUndefined();
  expect(transaction.mock.calls.filter(([tx]) => tx.purgeDeal === deal.id)).toHaveLength(1);
});

it('keeps a live receipt when the name check refuses the answer', async () => {
  const { store, repo } = await fixture();
  const receipt = store.get().ui.deleteDeal!.receipt!;
  const seen = vi.spyOn(repo, 'seen');
  await confirmDeleteDeal(store, receipt, { kind: 'typeName', name: 'Wrong name' });
  expect(store.get().ui.deleteDeal).toMatchObject({ receipt, error: 'Type the deal name exactly to delete it' });
  expect(seen).not.toHaveBeenCalled();
});
