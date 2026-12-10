// @vitest-environment node
// The import review matches every item to a workstream, on every path: here the worksheet layout No./Section/Request,
// which no model reads, at 2,400 items.
import { chained } from '../../src/domain/errors';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ApplyChecklistImport, PreviewChecklistImport, UndoChecklistImport,
} from '../../src/app/actions/checklistImport';
import { attachIntake } from '../../src/app/intakeFile';
import { ok } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { make } from './dealKit';
import { CreateDeal } from '../../src/app/commands/deals';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-ws-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const ITEMS = 2400;
const choices = { layer: 'broad' as const, askSame: false, askReword: false };
/** every third item is a lease; the stand-in model places those under Real Estate and leaves the rest unplaced */
const leaseAt = (at: number) => at % 3 === 0;
const text = (at: number) => leaseAt(at) ? `Lease ${at} is signed` : `Item ${at} is in place`;

async function appWithModel(match?: AiService['matchWorkstreams']) {
  const { store } = make();
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  store.services.ai.matchWorkstreams = match;
  return store;
}

async function previewFile(store: Awaited<ReturnType<typeof appWithModel>>, name: string, lines: string[]) {
  const file = path.join(root, name);
  fs.writeFileSync(file, ['No.,Section,Request', ...lines].join('\n'));
  const parsed = PreviewChecklistImport.input.parse({ ...choices, path: file });
  const bytes = new Uint8Array(fs.readFileSync(file));
  attachIntake(parsed, { name, arrayBuffer: async () => bytes.buffer });
  const preview = await PreviewChecklistImport.runParsed(store, parsed);
  if (!preview.ok) throw chained(preview.error.message, preview.error);
  return preview.value;
}

const rows = Array.from({ length: ITEMS }, (_, at) => `${at + 1},Corporate,${text(at)}`);
const stand = () => vi.fn<NonNullable<AiService['matchWorkstreams']>>(async ({ items }) =>
  ok({ matches: items.flatMap((item, at) => /^Lease/.test(item.text) ? [{ at, workstream: 'Real Estate' }] : []) }));

it('matches every item of a worksheet the model does not read, sending unplaced items to Other', async () => {
  const match = stand();
  const store = await appWithModel(match);
  const preview = await previewFile(store, 'sheet.csv', rows);
  expect(preview.items.map((item) => item.workstream)).toEqual(
    Array.from({ length: ITEMS }, (_, at) => leaseAt(at) ? 'Real Estate' : 'Other'));
  expect(preview.asked.workstream).toBe('done');
  expect(match).toHaveBeenCalledTimes(1);
});

it('does not send an item whose heading already names a workstream', async () => {
  const match = stand();
  const store = await appWithModel(match);
  await previewFile(store, 'heads.csv', ['1,Legal,Board minutes are filed', '2,Corporate,Lease 2 is signed']);
  expect(match.mock.calls[0][0].items.map((item) => item.text)).toEqual(['Lease 2 is signed']);
});

it('leaves items blank, and says so, when the model service has no matching call', async () => {
  const store = await appWithModel();
  const preview = await previewFile(store, 'none.csv', rows.slice(0, 5));
  expect(preview.items.every((item) => item.workstream === undefined)).toBe(true);
  expect(preview.asked.workstream).toBe('off');
});

it('says the match failed and still previews the items', async () => {
  const store = await appWithModel(async () => ({ ok: false, error: { kind: 'failed', message: 'no reply' } }));
  const preview = await previewFile(store, 'fail.csv', rows.slice(0, 5));
  expect(preview.asked.workstream).toBe('failed');
  expect(preview.items).toHaveLength(5);
});

it('keeps an earlier match when the same list is brought in again, and the deal items carry it', async () => {
  const store = await appWithModel(stand());
  const first = await previewFile(store, 'one.csv', rows.slice(0, 30));
  const applied = await ApplyChecklistImport.run(store, {
    layer: 'broad', items: first.items, rewords: [], useReword: [], file: '', revisions: first.revisions,
  } as never);
  expect(applied.ok).toBe(true);
  const held = Object.values(store.get().items).map((item) => [item.text, item.workstream]);
  expect(held).toContainEqual(['Lease 0 is signed', 'Real Estate']);
  expect(held).toContainEqual(['Item 1 is in place', 'Other']);
  // the model now answers differently, but a stored match is kept
  const changed = vi.fn<NonNullable<AiService['matchWorkstreams']>>(async () => ok({ matches: [] }));
  store.services.ai.matchWorkstreams = changed;
  const again = await previewFile(store, 'two.csv', rows.slice(0, 30));
  expect(again.items.map((item) => item.workstream)).toEqual(first.items.map((item) => item.workstream));
  expect(changed).not.toHaveBeenCalled();
});

const workstreamsOnDeal = (store: Awaited<ReturnType<typeof appWithModel>>) =>
  Object.values(store.get().items).map((item) => [item.text, item.workstream]);

it('fills the deal items imported while matching was unavailable, and undo takes the matches back', async () => {
  const store = await appWithModel();
  delete store.services.ai.matchWorkstreams;
  const first = await previewFile(store, 'one.csv', rows.slice(0, 30));
  const input = (preview: typeof first) => ({
    layer: 'broad', items: preview.items, rewords: [], useReword: [], file: '', revisions: preview.revisions,
  }) as never;
  expect((await ApplyChecklistImport.run(store, input(first))).ok).toBe(true);
  expect(workstreamsOnDeal(store).every(([, workstream]) => workstream === undefined)).toBe(true);
  store.services.ai.matchWorkstreams = stand();
  const again = await previewFile(store, 'two.csv', rows.slice(0, 30));
  const applied = await ApplyChecklistImport.run(store, input(again));
  if (!applied.ok) throw chained(applied.error.message, applied.error);
  expect(workstreamsOnDeal(store)).toContainEqual(['Lease 0 is signed', 'Real Estate']);
  expect(workstreamsOnDeal(store)).toContainEqual(['Item 1 is in place', 'Other']);
  const undone = await UndoChecklistImport.run(store, { handle: applied.value.handle });
  expect(undone.ok).toBe(true);
  expect(workstreamsOnDeal(store).every(([, workstream]) => workstream === undefined)).toBe(true);
});

it('never changes a match a deal item already has', async () => {
  const store = await appWithModel(stand());
  const first = await previewFile(store, 'one.csv', rows.slice(0, 30));
  const apply = (preview: typeof first, items: typeof first.items) => ApplyChecklistImport.run(store, {
    layer: 'broad', items, rewords: [], useReword: [], file: '', revisions: preview.revisions,
  } as never);
  await apply(first, first.items);
  const second = await previewFile(store, 'two.csv', rows.slice(0, 30));
  const other = second.items.map((item) => ({ ...item, workstream: 'Legal' }));
  expect((await apply(second, other)).ok).toBe(true);
  expect(workstreamsOnDeal(store)).toContainEqual(['Lease 0 is signed', 'Real Estate']);
  expect(workstreamsOnDeal(store)).toContainEqual(['Item 1 is in place', 'Other']);
});
