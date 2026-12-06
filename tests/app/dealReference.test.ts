// @vitest-environment node
import { expect, it } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { SetDealMember } from '../../src/app/commands/members';
import { resolveDealReference } from '../../src/app/dealReference';
import { ok } from '../../src/domain/result';
import { make } from './dealKit';

async function dealsNamed(...names: string[]) {
  const { store } = make();
  await store.boot();
  for (const name of names) {
    expect((await store.dispatch(CreateDeal, { name, folders: [] })).ok).toBe(true);
  }
  const deals = Object.values(store.get().deals);
  return { store, deals, resolve: (name: string) => resolveDealReference(store.get(), name) };
}

it('distinguishes typed deal references by the written inner spaces, not by case or accents', async () => {
  const { deals: [single, double], resolve } = await dealsNamed('Project Lucérne Ridge', 'Project Lucérne  Ridge');
  expect(resolve('  LUCERNE RIDGE ')).toEqual(ok(single.id));
  expect(resolve('lucerne  ridge')).toEqual(ok(double.id));
  expect(resolve('Lucérne   Ridge')).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(resolve('Lucérne-Ridge')).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(resolve(double.id)).toEqual(ok(double.id));
});

it('a typed name reports both equivalent owned deals but excludes deals not joined', async () => {
  const { store, deals, resolve } = await dealsNamed('Project Lucérne Ridge', 'Project LUCERNE Ridge');
  const [first, second] = deals;
  expect(resolve('Lucérne Ridge')).toMatchObject({
    ok: false, error: {
      kind: 'rejected', reason: 'ambiguous',
      matches: [{ id: first.id, name: 'Project Lucérne Ridge' }, { id: second.id, name: 'Project LUCERNE Ridge' }],
    },
  });
  expect(resolve(first.id)).toEqual(ok(first.id));
  expect((await store.dispatch(SetDealMember, { dealId: first.id, on: false })).ok).toBe(true);
  expect(resolve('lucerne ridge')).toEqual(ok(second.id));
  expect(resolve(first.id)).toEqual(ok(first.id));
});
