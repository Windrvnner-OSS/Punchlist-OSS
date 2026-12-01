// The shared helpers of the read actions: a deal by id or name, its records loaded, a page of rows (#1616).
import { describe, expect, it } from 'vitest';
import { paged, readDeal, resolveDeal } from '../../src/app/actions/reads';
import { CreateDeal } from '../../src/app/commands/deals';
import { SetDealMember } from '../../src/app/commands/members';
import { make, refusal } from './dealKit';

async function twoProsewares() {
  const made = make();
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  await made.store.dispatch(CreateDeal, { name: 'proseware ', folders: [] });
  const ids = Object.keys(made.store.get().deals);
  // the mock first pass renames a deal, so a test asks by the name the store holds
  const name = made.store.get().deals[ids[0]].name;
  return { made, ids, name };
}

describe('resolveDeal', () => {
  it('refuses a name two of the deals share and lists both', async () => {
    const { made, ids, name } = await twoProsewares();
    const error = refusal(resolveDeal(made.store, name.toUpperCase()));
    expect(error?.kind).toBe('rejected');
    for (const id of ids) expect(error?.message).toContain(id);
  });

  it('trims and ignores case when it looks a name up', async () => {
    const { made, ids, name } = await twoProsewares();
    const error = refusal(resolveDeal(made.store, ` ${name.toUpperCase()} `));
    expect(error?.kind).toBe('rejected');
    for (const id of ids) expect(error?.message).toContain(id);
  });

  it('takes the id of either deal', async () => {
    const { made, ids } = await twoProsewares();
    for (const id of ids) {
      const found = resolveDeal(made.store, id);
      expect(found.ok && found.value.id).toBe(id);
    }
  });

  it('leaves a deal off the person\'s list out of the refusal', async () => {
    const { made, ids, name } = await twoProsewares();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const all = Object.keys(made.store.get().deals);
    const other = all.find((id) => !ids.includes(id))!;
    await made.store.dispatch(SetDealMember, { dealId: other, on: false });
    const error = refusal(resolveDeal(made.store, name));
    expect(error?.message).not.toContain(other);
    for (const id of ids) expect(error?.message).toContain(id);
  });

  it('says a name no deal has is not found', async () => {
    const { made } = await twoProsewares();
    expect(refusal(resolveDeal(made.store, 'Nothing'))?.kind).toBe('notFound');
  });
});

describe('readDeal', () => {
  it('refuses with one fixed sentence when the deal\'s records cannot be listed', async () => {
    const made = make();
    await made.store.boot();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const name = Object.values(made.store.get().deals)[0].name;
    const list = made.repo.list.bind(made.repo);
    made.repo.list = (async (kind: any, dealId?: string) =>
      dealId ? { ok: false, error: { kind: 'failed', message: 'disk on fire' } } : list(kind, dealId)) as any;
    const result = await readDeal(made.store, name);
    expect(refusal(result)).toEqual({ kind: 'failed', message: 'The deal could not be read' });
  });

  it('hands back a deal whose records load', async () => {
    const made = make();
    await made.store.boot();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const name = Object.values(made.store.get().deals)[0].name;
    const result = await readDeal(made.store, name.toLowerCase());
    expect(result.ok && result.value.name).toBe(name);
  });
});

describe('paged', () => {
  const rows = Array.from({ length: 2000 }, (_, index) => `row ${index}`);

  it('cuts 2,000 rows into pages of 25', () => {
    const last = paged(rows, 80, (row) => row);
    expect(last.items).toHaveLength(25);
    expect(last.pages).toBe(80);
    expect(paged(rows, 81, (row) => row).items).toHaveLength(0);
  });

  it('starts at the first page', () => {
    expect(paged(rows, undefined, (row) => row).items[0]).toBe('row 0');
  });
});
