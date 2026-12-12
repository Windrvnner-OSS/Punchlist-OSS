import { processDeadlines } from '../setup/processDeadlines';
// ListFindings and GetFinding: a deal's findings, paged and read by id (#1616).
import { describe, expect, it, vi } from 'vitest';
import { GetFinding, ListFindings } from '../../src/app/actions/readFindings';
import { CATALOG } from '../fixtures/catalogEntries';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { dealFindings, groupedFindings } from '../../src/app/state';
import { FINDINGS, largeDeal, make, refusal } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

const get = (made: ReturnType<typeof make>, deal: string, finding: string) =>
  GetFinding.run(made.store, GetFinding.input.parse({ deal, finding }));
const list = (made: ReturnType<typeof make>, deal: string, page?: number) =>
  ListFindings.run(made.store, ListFindings.input.parse({ deal, page }));

/** a second deal with one finding of its own, and that finding's id */
async function otherDealFinding(made: ReturnType<typeof make>) {
  const before = new Set(Object.keys(made.store.get().deals));
  await made.store.dispatch(CreateDeal, { name: 'Other', folders: [] });
  const other = Object.values(made.store.get().deals).find((deal) => !before.has(deal.id))!.id;
  await made.store.dispatch(CreateFinding, { dealId: other, title: 'Elsewhere', workstream: 'Legal' }, { quiet: true });
  return dealFindings(made.store.get(), other)[0].id;
}

describe('the finding read actions', () => {
  it('are in the catalog and refuse empty inputs in their schemas', () => {
    const names = CATALOG.map((entry) => entry.name);
    expect(names).toContain('ListFindings');
    expect(names).toContain('GetFinding');
    expect(GetFinding.input.safeParse({ deal: 'd', finding: '' }).success).toBe(false);
    expect(ListFindings.input.safeParse({ deal: '' }).success).toBe(false);
    expect(ListFindings.input.safeParse({ deal: 'd', page: 0 }).success).toBe(false);
  });
});

describe('ListFindings', () => {
  it('pages the first pass findings and 150 more as six full pages, a short one and then none', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const all = groupedFindings(made.store.get(), dealId).findings.map((finding) => finding.id);
    const pages = [];
    for (let page = 1; page <= 6; page++) {
      const result = await list(made, dealId, page);
      expect(result.ok && result.value.items).toHaveLength(25);
      pages.push(...(result.ok ? result.value.items.map((finding) => finding.id) : []));
    }
    const short = await list(made, dealId, 7);
    expect(all.length).toBeGreaterThan(FINDINGS);
    expect(short.ok && short.value.items.map((finding) => finding.id)).toEqual(all.slice(150));
    expect(all.slice(0, 150)).toEqual(pages);
    const past = await list(made, dealId, 8);
    expect(past.ok && past.value.items).toHaveLength(0);
  });
});

describe('GetFinding', () => {
  it('reads a finding by its id', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const target = dealFindings(made.store.get(), dealId)[77];
    const result = await get(made, dealId, target.id);
    expect(result.ok && result.value.id).toBe(target.id);
  });

  it('does not find a finding of another deal or an unknown id', async () => {
    const made = make();
    const dealId = await largeDeal(made);
    const foreign = await otherDealFinding(made);
    expect(refusal(await get(made, dealId, foreign))?.kind).toBe('notFound');
    expect(refusal(await get(made, dealId, 'f_missing'))?.kind).toBe('notFound');
  });
});

it('orders 2000 findings once and reads checklist links only once for a page', async () => {
  const made = make();
  const dealId = await largeDeal(made);
  const state = made.store.get();
  const sample = dealFindings(state, dealId)[0];
  let reads = 0;
  let scans = 0;
  const findings = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => {
    const id = `finding-${index}`;
    return [id, { ...sample, id, itemId: undefined, onLists: [] }];
  }));
  const rows = Array.from({ length: 2000 }, (_, index) => ({
    id: `item-${index}`, text: 'Provide a permit', result: 'gap' as const, docs: [],
    get findingId() {
      reads++;
      return undefined;
    },
  }));
  const snapshot = {
    ...state,
    findings: new Proxy(findings, {
      ownKeys(target) {
        scans++;
        return Reflect.ownKeys(target);
      },
    }),
    checklists: { ...state.checklists, [dealId]: rows },
  };
  const load = vi.spyOn(made.store, 'loadDeal').mockResolvedValue(undefined);
  const get = vi.spyOn(made.store, 'get').mockReturnValue(snapshot);
  try {
    const result = await list(made, dealId);
    expect(result.ok && result.value.items).toHaveLength(25);
    expect({ scans, reads }).toEqual({ scans: 1, reads: 2000 });
  } finally {
    load.mockRestore();
    get.mockRestore();
  }
});

it('fetches a finding by ID without enumerating the 2000 findings in the deal', async () => {
  const made = make();
  const dealId = await largeDeal(made);
  const state = made.store.get();
  const target = dealFindings(state, dealId)[0];
  const findings = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => {
    const id = index ? `finding-${index}` : target.id;
    return [id, { ...target, id }];
  }));
  let scans = 0;
  const load = vi.spyOn(made.store, 'loadDeal').mockResolvedValue(undefined);
  const getState = vi.spyOn(made.store, 'get').mockReturnValue({
    ...state,
    findings: new Proxy(findings, {
      ownKeys(records) {
        scans++;
        return Reflect.ownKeys(records);
      },
    }),
  });
  try {
    const result = await get(made, dealId, target.id);
    expect(result.ok && result.value.id).toBe(target.id);
    expect(scans).toBe(0);
  } finally {
    load.mockRestore();
    getState.mockRestore();
  }
});
