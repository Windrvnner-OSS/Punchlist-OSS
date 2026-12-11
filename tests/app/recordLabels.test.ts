import { expectOk } from '../expectOk';
import { expect, it } from 'vitest';
import { ListFindings } from '../../src/app/actions/readFindings';
import { Conflicts, Deleted } from '../../src/app/actions/readRecordVersions';
import { keepAside } from '../../src/app/commands/keptVersions';
import { SetItemsOff } from '../../src/app/commands/checklist';
import { EditFinding } from '../../src/app/commands/findings';
import { conflictLabel } from '../../src/app/recordLabel';
import { initialState, type Conflict } from '../../src/app/state';
import { render } from '../../src/cli/output';
import { Item } from '../../src/domain/checklist';
import { Tombstone } from '../../src/domain/model';
import { fail, ok } from '../../src/domain/result';
import { twoPcs } from './pcs';

const prefix = 'Insurance coverage and supporting evidence '.repeat(4);
const titles = [prefix + 'renewal\n\x1b[31m confirmed', prefix + 'expiry\r\u009b31m confirmed'];
const escapedTitles = [prefix + 'renewal\\n\\u001b[31m confirmed', prefix + 'expiry\\r\\u009b31m confirmed'];

it('distinguishes same-titled finding conflicts by record ID without shortening the title', async () => {
  const { A: firstPc, dealId, fid } = await twoPcs();
  const state = firstPc.store.get();
  const [title] = titles;
  for (const id of [fid, 'f_' + '2'.repeat(26)]) {
    const finding = { ...state.findings[fid], id, title };
    const version = {
      id: 'revision', from: 'PC A', by: 'Reviewer', at: finding.updatedAt, data: finding, raw: finding,
    };
    const other = { ...finding, body: ['Another version'] };
    const otherVersion = { ...version, id: 'other-revision', data: other, raw: other };
    const conflict: Conflict = { kind: 'finding', id, dealId, versions: [version, otherVersion] };
    expect(conflictLabel(initialState(), conflict)).toBe(`The finding “${title}” (${id})`);
    state.findings[id] = finding;
    state.conflicts[id] = conflict;
    const refused = await firstPc.store.dispatch(EditFinding, {
      dealId, findingId: id, title: 'Revised finding', workstream: finding.workstream, body: [],
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    const shown = render('edit-finding', null, fail(refused.error), 'text').text;
    expect(shown.split('\n')[0]).toBe(
      `The finding “${prefix}renewal [31m confirmed” (${id}) has two versions. Choose one first`,
    );
    expect(shown).not.toMatch(/[\u001b\u009b]/);
    expect(version.raw.title).toBe(title);
  }
});

it('preserves the saved title in the structured finding list', async () => {
  const { A: firstPc, dealId } = await twoPcs();
  const result = await ListFindings.run(firstPc.store, { deal: dealId });
  expect(result.ok && result.value.items.map(({ title }) => title)).toEqual(['Lock-up ratio below covenant']);
});

it('keeps complete checklist labels and renders each conflict with its record ID', async () => {
  const { A: firstPc, dealId, fid } = await twoPcs();
  const state = firstPc.store.get();
  const at = state.findings[fid].updatedAt;
  const ids = ['i_' + '1'.repeat(24), 'i_' + '2'.repeat(24)];
  for (const [index, title] of titles.entries()) {
    const id = ids[index];
    const item = Item.parse({ id, dealId, rev: 1, createdAt: at, updatedAt: at, text: title });
    const version = { id: 'revision', from: 'PC A', by: 'Reviewer', at, data: item, raw: item };
    const otherItem = { ...item, off: true };
    const otherVersion = { ...version, id: 'other-revision', data: otherItem, raw: otherItem };
    const conflict: Conflict = { kind: 'item', id, dealId, versions: [version, otherVersion] };
    state.items[id] = item;
    state.conflicts[id] = conflict;
    const refused = await firstPc.store.dispatch(SetItemsOff, { dealId, off: [id] });
    expect(!refused.ok && refused.error.message)
      .toBe(`The checklist item “${title}” (${id}) has two versions. Choose one first`);
  }
  const result = await Conflicts.run(firstPc.store, { deal: dealId, kind: 'item' });
  expectOk(result);
  if (!result.ok) return;
  const shown = render('conflicts', null, ok({ kind: 'action', data: result.value }), 'text').text;
  for (const [index, id] of ids.entries()) {
    expect(shown).toContain(`title=${escapedTitles[index]} recordId=${id}`);
  }
});

it('renders full kept-version titles with distinct entry IDs without changing the snapshots', async () => {
  const { A: firstPc, dealId, fid } = await twoPcs();
  const state = firstPc.store.get();
  const finding = state.findings[fid];
  const snapshots = titles.map((title) => ({ ...finding, title }));
  const aside = snapshots.map((snapshot) => ({
    snapshot, by: 'Reviewer', from: 'PC B', at: finding.updatedAt, edited: true,
  }));
  const { upserts, ids } = keepAside('finding', dealId, fid, aside, [finding]);
  const repeated = keepAside('finding', dealId, fid, [...aside].reverse(), [finding]);
  expect(repeated.ids).toEqual([...ids].reverse());
  expect(new Set(ids).size).toBe(2);
  for (const { record } of upserts) {
    const note = Tombstone.parse(record);
    state.tombstones[note.id] = note;
  }
  const deleted = await Deleted.run(firstPc.store, { deal: dealId });
  expectOk(deleted);
  if (!deleted.ok) return;
  const shown = render('deleted', null, ok({ kind: 'action', data: deleted.value }), 'text').text;
  for (const [index, id] of ids.entries()) {
    expect(shown).toContain(`id=${id} title=${escapedTitles[index]}`);
    expect(state.tombstones[id]).toMatchObject({ title: titles[index], snapshot: snapshots[index], of: fid });
  }
  expect(shown).not.toMatch(/[\u001b\u009b]/);
});
