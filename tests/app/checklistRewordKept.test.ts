// @vitest-environment node
// A reworded checklist item keeps both wordings, so importing the original wording again finds the stored item and
// never adds a second one (decision: reworded items are not duplicated by a re-import).
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { expectOk } from '../expectOk';
import { chained } from '../../src/domain/errors';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApplyChecklistImport, PreviewChecklistImport } from '../../src/app/actions/checklistImport';
import { bringIn } from '../../src/app/checklistImport';
import { CreateDeal } from '../../src/app/commands/deals';
import { attachIntake } from '../../src/app/intakeFile';
import { ok } from '../../src/domain/result';
import type { ChecklistRewording } from '../../src/domain/checklistImport';
import type { Page } from '../../src/domain/page';
import type { ListItem } from '../../src/domain/checklist';
import { make } from './dealKit';
import { actionData, checklistHost, generalId } from './hostedChecklistFixture';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-reword-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const ITEMS = 2000;
const choices = { layer: 'broad' as const, askSame: false, askReword: false };
const original = (at: number) => `Provide the executed agreement for item ${at}`;
const reworded = (at: number) => `Confirm the executed agreement for item ${at}`;

/** A deal holding 2,000 items, every tenth one reworded (so it holds the file's wording as `was`). */
async function dealWithRewordedItems() {
  const { store } = make();
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const items: ListItem[] = Array.from({ length: ITEMS }, (_, at) => at % 10
    ? { text: original(at), section: 'Legal' }
    : { text: reworded(at), was: original(at), section: 'Legal' });
  const list = { layer: 'broad' as const, name: '', items, file: '', fileDate: '' };
  expectOk(await bringIn(store, list));
  return store;
}

const dealTexts = (store: Awaited<ReturnType<typeof dealWithRewordedItems>>) =>
  Object.values(store.get().items).map((item) => item.text).sort();

const tenth = Array.from({ length: ITEMS / 10 }, (_, at) => at * 10);
type Preview = Awaited<ReturnType<typeof PreviewChecklistImport.run>>;

/** Brings in what the preview returned, taking no rewording of its own, and returns the deal's wordings after. */
async function applyPreview(store: Awaited<ReturnType<typeof dealWithRewordedItems>>, preview: Preview) {
  if (!preview.ok) throw chained(preview.error.message, preview.error);
  expect(preview.value.rewords.map(({ at, earlier }) => ({ at, earlier })))
    .toEqual(tenth.map((at) => ({ at, earlier: true })));
  const applied = await ApplyChecklistImport.run(store, {
    layer: 'broad', items: preview.value.items, rewords: preview.value.rewords,
    useReword: [], file: '', revisions: preview.value.revisions,
  } as never);
  if (!applied.ok) throw chained(applied.error.message, applied.error);
  return dealTexts(store);
}

it('imports the original wording again from a worksheet without adding a second item', async () => {
  const store = await dealWithRewordedItems();
  const before = dealTexts(store);
  expect(before).toHaveLength(ITEMS);
  const file = path.join(root, 'again.csv');
  const rows = Array.from({ length: ITEMS }, (_, at) => `${at + 1},Legal,${original(at)}`);
  fs.writeFileSync(file, ['No.,Section,Request', ...rows].join('\n'));
  const parsed = PreviewChecklistImport.input.parse({ ...choices, path: file });
  const bytes = new Uint8Array(fs.readFileSync(file));
  attachIntake(parsed, { name: 'again.csv', arrayBuffer: async () => bytes.buffer });
  expect(await applyPreview(store, await PreviewChecklistImport.runParsed(store, parsed))).toEqual(before);
}, processTimeout);

it('imports the original wording again from a model-read list without adding a second item', async () => {
  const store = await dealWithRewordedItems();
  const before = dealTexts(store);
  const lines = Array.from({ length: ITEMS }, (_, at) => original(at));
  store.services.ai.readList = async () => ok({ lines: lines.map((_, at) => ({ n: at + 1, k: 'item' as const })) });
  const preview = await PreviewChecklistImport.run(store, { ...choices, text: lines.join('\n') });
  expect(await applyPreview(store, preview)).toEqual(before);
});

it('re-imports the same 2,000 rows with their 100 saved splits and no new model suggestions', async () => {
  const proposals = Array.from({ length: ITEMS / 20 }, (_, index) => {
    const at = index * 20;
    return { at, parts: [`Agreement ${at} is signed.`, `Certificate ${at} is filed.`] };
  });
  const splits = new Map(proposals.map(({ at, parts }) => [at, parts]));
  const title = 'Terms and Conditions';
  const lines = Array.from({ length: ITEMS }, (_, at) => at === 1 ? title : original(at));
  for (const { at } of proposals) lines[at] = `Agreement ${at} is signed and certificate ${at} is filed.`;
  const { store, peer } = await checklistHost(1, lines);
  const text = ['Legal', ...lines].join('\n');
  store.services.ai.readList = async () => ok({
    lines: [{ n: 1, k: 'section' }, ...lines.map((_, at) => ({ n: at + 2, k: 'item' as const }))],
  });
  const reword = vi.fn(async () => ok(proposals));
  store.services.ai.reword = reword;
  type PreviewPage = {
    preview: string;
    items: Page<ListItem>;
    rewords: Page<ChecklistRewording & { earlier?: boolean }>;
    useReword: Page<number>;
  };
  const preview = async (askReword: boolean) => {
    const first = actionData<PreviewPage>(await peer.dispatch({
      name: 'PreviewChecklistImport', input: { ...choices, text, askReword },
    }));
    const rewords = [...first.rewords.items];
    const useReword = [...first.useReword.items];
    for (let page = 2; page <= first.rewords.pages; page++) {
      const next = actionData<PreviewPage>(await peer.dispatch({
        name: 'PreviewChecklistImport', input: { previewHandle: first.preview, page },
      }));
      rewords.push(...next.rewords.items);
      useReword.push(...next.useReword.items);
    }
    return { preview: first.preview, total: first.items.total, rewords, useReword };
  };
  const apply = async (previewHandle: string, useReword?: number[]) => actionData(await peer.dispatch({
    name: 'ApplyChecklistImport', input: { previewHandle, useReword },
  }));
  const first = await preview(true);
  expect(first.total).toBe(ITEMS);
  expect(first.rewords).toEqual(proposals);
  expect(first.useReword).toEqual([]);
  const positions = proposals.map(({ at }) => at);
  await apply(first.preview, positions);
  const before = store.get();
  const saved = before.firmList[generalId].items;
  const ids = Object.keys(before.items);
  expect(ids).toHaveLength(2100);
  expect(saved).toEqual(lines.flatMap((text, at) => {
    const group = { section: 'Legal', workstream: 'Legal' };
    return splits.get(at)?.map((part) => ({ ...group, text: part, was: text })) ?? [{ ...group, text }];
  }));
  const again = await preview(false);
  expect(again.total).toBe(ITEMS);
  expect(again.rewords).toEqual(proposals.map((proposal) => ({ ...proposal, earlier: true })));
  expect(again.useReword).toEqual(positions);
  expect(reword).toHaveBeenCalledTimes(1);
  expect(await apply(again.preview)).toMatchObject({ items: 0, undo: { handle: '' } });
  const explicitEmpty = await preview(false);
  expect(await apply(explicitEmpty.preview, [])).toMatchObject({ items: 0, undo: { handle: '' } });
  expect(store.get().firmList[generalId].items).toEqual(saved);
  expect(Object.keys(store.get().items)).toEqual(ids);
  expect(store.get().ops).toEqual(before.ops);
});
