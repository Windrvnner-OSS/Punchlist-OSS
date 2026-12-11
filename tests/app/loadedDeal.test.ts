import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// loadedDeal loads a deal's records and refuses with the store's own text when they cannot be read (#1627).
import { expectOk } from '../expectOk';
import { describe, expect, it, vi } from 'vitest';
import { loadedDeal } from '../../src/app/actions/loadedDeal';
import { DEAL_LOAD_FAILED } from '../../src/app/dealLoadFailed';
import { Store } from '../../src/app/store';
import { fail } from '../../src/domain/result';
import { largeDeal, make, refusal } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

describe('loadedDeal', () => {
  it('is ok for a deal whose records can be read', async () => {
    const { store, dealId } = await readyDeal();
    expectOk(await loadedDeal(store, dealId));
  });

  it('refuses as unreachable, with the store\'s text, when the records cannot be read', async () => {
    const { store, repo, dealId } = await readyDeal();
    const fresh = new Store(store.services);
    await fresh.boot();
    repo.list = async () => fail({ kind: 'unreachable', message: 'The folder cannot be read' });
    const result = await loadedDeal(fresh, dealId);
    expect(refusal(result)).toEqual({ kind: 'unreachable', message: DEAL_LOAD_FAILED });
    expect(fresh.get().dealLoad[dealId]).toBe('failed');
  });
});

async function readyDeal() {
  const made = make();
  const dealId = await largeDeal(made);
  return { ...made, dealId };
}
