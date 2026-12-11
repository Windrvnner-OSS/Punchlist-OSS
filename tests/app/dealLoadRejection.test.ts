import { processDeadlines } from '../setup/processDeadlines';
import { expect, it, vi } from 'vitest';
import { dealQuestions, dealFindings } from '../../src/app/state';
import { FINDINGS, QUESTIONS, freshStore, largeDeal, make } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

it('clears the loading mark after a row throws and retries the full deal', async () => {
  const original = make();
  const dealId = await largeDeal(original);
  const store = await freshStore(original.store, dealId);
  const repo = store.services.repo;
  const list = repo.list.bind(repo);
  repo.list = async (kind, scope) => {
    const result = await list(kind, scope);
    if (!result.ok || kind !== 'question' || scope !== dealId) return result;
    const last = result.value.length - 1;
    return {
      ...result,
      value: result.value.map((row, index) => index === last ? {
        ...row,
        get envelope(): never { throw new Error('Could not read row'); },
      } : row),
    };
  };
  await store.loadDeal(dealId, { gaps: false });
  expect(store.get().dealLoad[dealId]).toBe('failed');
  expect(dealQuestions(store.get(), dealId)).toHaveLength(0);
  repo.list = list;
  await store.loadDeal(dealId, { gaps: false });
  expect(store.get().dealLoad[dealId]).toBe('loaded');
  expect(dealQuestions(store.get(), dealId)).toHaveLength(QUESTIONS);
  expect(dealFindings(store.get(), dealId).length).toBeGreaterThanOrEqual(FINDINGS);
});
