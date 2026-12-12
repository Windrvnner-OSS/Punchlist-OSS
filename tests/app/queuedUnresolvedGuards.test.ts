import { expect, it } from 'vitest';
import { linksForAsk } from '../../src/app/askSubmission';
import { AddUnresolved } from '../../src/app/commands/addUnresolved';
import { unresolvedTargets } from '../../src/app/state';
import { Deal, Finding } from '../../src/domain/model';
import { Item } from '../../src/domain/checklist';
import { make } from './importKit';

const dealId = 'd_00000000000000000000000000';
const itemId = 'i_000000000000000000000000';
const findingId = 'f_00000000000000000000000000';
const at = '2026-12-12T10:00:00.000Z';
const recordTimes = { createdAt: at, updatedAt: at };
const text = 'Provide the compliance certificate';
const add = { text, workstream: 'Legal', linkedFinding: findingId };

function fixture() {
  const { store } = make();
  const finding = Finding.parse({
    id: findingId, dealId, ...recordTimes, origin: 'human', raisedAt: at, title: text, workstream: 'Legal', rev: 3,
  });
  const item = Item.parse({ id: itemId, dealId, text, rev: 4, ...recordTimes });
  const state = {
    ...store.get(),
    deals: { [dealId]: Deal.parse({ id: dealId, name: 'Financing', ...recordTimes, rev: 0 }) },
    items: { [itemId]: item },
    findings: { [findingId]: finding },
    checklists: { [dealId]: [{ id: itemId, text, result: 'finding' as const, findingId, docs: [] }] },
  };
  return { state, item, ctx: store.planContext('') };
}

it('excludes a reverse-linked finding when its item is off, as the individual ask does', () => {
  const { state, item } = fixture();
  state.items[itemId] = { ...item, off: true };
  expect(linksForAsk(state, dealId, { kind: 'finding', findingId, itemId })).toMatchObject({ ok: false });
  expect(unresolvedTargets(state, dealId)).toEqual([]);
  expect(linksForAsk(state, dealId, { kind: 'checklist', findingId, itemId })).toMatchObject({ ok: true });
});

it('refuses a queued finding addition after its checklist item is turned off', () => {
  const { state, item, ctx } = fixture();
  expect(unresolvedTargets(state, dealId)).toHaveLength(1);
  state.items[itemId] = { ...item, off: true, rev: 5 };
  expect(AddUnresolved.plan(state, { dealId, add: [add], link: [] }, ctx)).toMatchObject({
    ok: false, error: { kind: 'rejected', message: 'Its checklist item is turned off' },
  });
});
