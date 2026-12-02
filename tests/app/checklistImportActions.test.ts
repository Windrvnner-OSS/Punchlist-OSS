// @vitest-environment node
// Previewing and applying a checklist list import are actions: the preview writes nothing, the apply brings the list
// in and reports what it wrote (#1627).
import { describe, expect, it, vi } from 'vitest';
import {
  ApplyChecklistImport, PreviewChecklistImport, UndoChecklistImport,
} from '../../src/app/actions/checklistImport';
import { NOT_IN_PREVIEW } from '../../src/app/actions/importParts';
import { CATALOG } from '../../src/app/catalog';
import { bringIn, undoBringIn } from '../../src/app/checklistImport';
import { CreateDeal } from '../../src/app/commands/deals';
import { LIST_CHANGED_SINCE_REVIEW, LIST_HAS_NO_ITEMS, SetItemsOff } from '../../src/app/commands/checklist';
import { firmOf, listId } from '../../src/domain/checklist';
import type { LineRead } from '../../src/domain/listRead';
import { fail, ok, rejected } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { operations, refusal } from './dealKit';
import { recoveryApp } from './recoveryKit';

const ITEMS = 300;
const REPEATS = 20;
const DEALS = ['Proseware', 'Wingtip', 'Fabrikam'];
const HEADING = 'Project diligence';
const NOTE = 'Cover note for counsel';
const UNPLACED = 'A line the model never names';
const REWORDS = [{ at: 1, text: 'Confirm the executed agreement for item 1' }];

/** 300 items, the last 20 worded as the first 20, under a heading, then a note and a line the model never names. */
function pastedList() {
  const fresh = Array.from(
    { length: ITEMS - REPEATS }, (_, index) => `Provide the executed agreement for item ${index}`);
  const lines = [HEADING, ...fresh, ...fresh.slice(0, REPEATS), NOTE, UNPLACED];
  return { text: lines.join('\n'), lines };
}

/** The model's reading: the heading, every item, the note left out, and the last line never named. */
function modelReading(lines: string[]): LineRead[] {
  return lines.flatMap((line, index): LineRead[] => {
    const n = index + 1;
    if (line === HEADING) return [{ n, k: 'section' }];
    if (line === NOTE) return [{ n, k: 'left' }];
    if (line === UNPLACED) return [];
    return [{ n, k: 'item' }];
  });
}

/** A firm of three open deals whose model service reads, rewords and compares as the stand-ins say. */
type StandIns = Pick<AiService, 'readList' | 'sameMeaning'>;
async function firmApp(overrides: Partial<StandIns> = {}) {
  const app = recoveryApp();
  const { store } = app;
  await store.boot();
  for (const name of DEALS) await store.dispatch(CreateDeal, { name, folders: [] });
  const { text, lines } = pastedList();
  const readList = vi.fn<NonNullable<AiService['readList']>>(
    overrides.readList ?? (async () => ok({ lines: modelReading(lines) })));
  store.services.ai.readList = readList;
  store.services.ai.reword = async () => ok(REWORDS);
  store.services.ai.sameMeaning = overrides.sameMeaning ?? (async () => ok({ pairs: [] }));
  return { ...app, text, readList };
}

const generalItems = (store: ReturnType<typeof recoveryApp>['store']) =>
  store.get().firmList[listId('broad', '')]?.items ?? [];
const dealItems = (store: ReturnType<typeof recoveryApp>['store']) =>
  Object.values(store.get().items).filter((item) => !item.off);
const repeated = Array.from({ length: REPEATS }, (_, index) => ITEMS - REPEATS + index);

async function previewed(app: Awaited<ReturnType<typeof firmApp>>) {
  const preview = await PreviewChecklistImport.run(app.store, { layer: 'broad', text: app.text });
  if (!preview.ok) throw new Error(preview.error.message);
  return preview.value;
}

describe('the checklist import actions in the catalog', () => {
  it('are both in the catalog and neither asks first', () => {
    expect(CATALOG.find((entry) => entry.name === 'PreviewChecklistImport')).toBe(PreviewChecklistImport);
    expect(CATALOG.find((entry) => entry.name === 'ApplyChecklistImport')).toBe(ApplyChecklistImport);
    expect(PreviewChecklistImport).toMatchObject({ kind: 'action', confirms: false });
    expect(ApplyChecklistImport).toMatchObject({ kind: 'action', confirms: false });
  });
});

describe('the checklist import actions on a general list of 300 items and 3 deals', { timeout: 120_000 }, () => {
  it('previews the items, the repeated ones and the lines left out, and writes nothing', async () => {
    const app = await firmApp();
    const before = operations(app.store);
    const preview = await previewed(app);
    expect(preview.items).toHaveLength(ITEMS);
    expect(preview.items[0]).toEqual({ text: 'Provide the executed agreement for item 0', section: HEADING });
    expect(preview.duplicates.map(({ b }) => b).sort((a, b) => a - b)).toEqual(repeated);
    expect(preview.left).toEqual([{ line: ITEMS + 2, text: NOTE }, { line: ITEMS + 3, text: UNPLACED }]);
    expect(preview.rewords).toEqual(REWORDS);
    expect(preview).toMatchObject({ layer: 'broad', name: '', file: '', useReword: [] });
    expect(preview.target).toEqual({ id: listId('broad', ''), replaces: null });
    expect(operations(app.store)).toBe(before);
    expect(generalItems(app.store)).toEqual([]);
  });

  it('applies the preview less the rows removed, to the list and every deal, and Undo takes it back', async () => {
    const app = await firmApp();
    const preview = await previewed(app);
    const input = ApplyChecklistImport.input.parse({ ...preview, remove: repeated });
    const applied = await ApplyChecklistImport.run(app.store, input);
    if (!applied.ok) throw new Error(applied.error.message);
    const kept = ITEMS - REPEATS;
    expect(applied.value).toMatchObject({ items: kept * DEALS.length, deals: DEALS.length, missed: [] });
    expect(generalItems(app.store)).toHaveLength(kept);
    expect(dealItems(app.store)).toHaveLength(kept * DEALS.length);
    expect((await undoBringIn(app.store, applied.value.opIds)).ok).toBe(true);
    expect(firmOf(app.store.get().firmList).lists).toEqual([]);
    expect(dealItems(app.store)).toEqual([]);
  });

  it('writes the rewordings taken, keeping the file\'s own wording', async () => {
    const app = await firmApp();
    const preview = await previewed(app);
    const input = ApplyChecklistImport.input.parse({ ...preview, remove: repeated, useReword: [REWORDS[0].at] });
    expect((await ApplyChecklistImport.run(app.store, input)).ok).toBe(true);
    expect(generalItems(app.store)[1]).toMatchObject({
      text: REWORDS[0].text, was: 'Provide the executed agreement for item 1',
    });
  });

  it('writes nothing for the same list brought in again, and refuses a preview already applied', async () => {
    const app = await firmApp();
    const first = await previewed(app);
    const input = ApplyChecklistImport.input.parse({ ...first, remove: repeated });
    expect((await ApplyChecklistImport.run(app.store, input)).ok).toBe(true);
    const before = operations(app.store);
    const repeat = await ApplyChecklistImport.run(app.store, input);
    expect(repeat.ok ? null : repeat.error.message).toBe(LIST_CHANGED_SINCE_REVIEW);
    const again = ApplyChecklistImport.input.parse({ ...(await previewed(app)), remove: repeated });
    const applied = await ApplyChecklistImport.run(app.store, again);
    expect(applied.ok && applied.value).toEqual({ opIds: [], items: 0, deals: 0, missed: [] });
    expect(operations(app.store)).toBe(before);
  });

  it('refuses a list changed between the preview and the apply', async () => {
    const app = await firmApp();
    const preview = await previewed(app);
    const items = [{ text: 'Insurance is in place' }];
    const other = { layer: 'broad' as const, name: '', items, file: '', fileDate: '' };
    expect((await bringIn(app.store, other)).ok).toBe(true);
    const before = operations(app.store);
    const applied = await ApplyChecklistImport.run(app.store, ApplyChecklistImport.input.parse(preview));
    expect(applied.ok ? null : applied.error.message).toBe(LIST_CHANGED_SINCE_REVIEW);
    expect(operations(app.store)).toBe(before);
  });

  it('flags a sector list\'s items the general list holds, and refuses once the general list changed', async () => {
    const app = await firmApp();
    const general = { layer: 'broad' as const, name: '', file: '', fileDate: '' };
    const held = [{ text: 'Provide the executed agreement for item 3' }];
    expect((await bringIn(app.store, { ...general, items: held })).ok).toBe(true);
    const run = await PreviewChecklistImport.run(app.store, { layer: 'sector', name: 'Solar', text: app.text });
    if (!run.ok) throw new Error(run.error.message);
    const preview = run.value;
    expect(preview.duplicates.filter((pair) => pair.inAgainst).map(({ a }) => a)).toEqual([3, ITEMS - REPEATS + 3]);
    expect(preview.generalTexts).toEqual([held[0].text]);
    expect(preview.revisions.general).toBe(app.store.get().firmList[listId('broad', '')]!.rev);
    expect((await bringIn(app.store, { ...general, items: [{ text: 'Insurance is in place' }] })).ok).toBe(true);
    const applied = await ApplyChecklistImport.run(app.store, ApplyChecklistImport.input.parse(preview));
    expect(applied.ok ? null : applied.error.message).toBe(LIST_CHANGED_SINCE_REVIEW);
  });

  it('returns the model service\'s own error when the list cannot be read, and writes nothing', async () => {
    const app = await firmApp({ readList: async () => fail({ kind: 'failed', message: 'Unavailable' }) });
    const before = operations(app.store);
    const preview = await PreviewChecklistImport.run(app.store, { layer: 'broad', text: app.text });
    expect(preview.ok ? null : preview.error).toEqual({ kind: 'failed', message: 'Unavailable' });
    expect(operations(app.store)).toBe(before);
  });

  it('reads a pasted table by its cells and lists a row left out as pasted (#1061, #1227)', async () => {
    const lines: LineRead[] = [{ n: 1, k: 'columns' }, { n: 2, k: 'item' }, { n: 3, k: 'left' }];
    const app = await firmApp({ readList: async () => ok({ lines, cells: { item: 2 } }) });
    const text = 'Workstream\tRequest\nLegal\tProvide the lease\nNote\tFor counsel';
    const preview = await PreviewChecklistImport.run(app.store, { layer: 'broad', text });
    expect(preview.ok && preview.value.items).toEqual([{ text: 'Provide the lease' }]);
    expect(preview.ok && preview.value.left).toEqual([{ line: 3, text: 'Note\tFor counsel' }]);
  });

  it('refuses an unnamed list before asking the model', async () => {
    const app = await firmApp();
    const preview = await PreviewChecklistImport.run(app.store, { layer: 'sector', text: app.text });
    expect(preview.ok ? null : preview.error.message).toBe('Name the sector, as deals will pick it');
    expect(app.readList).not.toHaveBeenCalled();
  });

  it('takes its own output back as input', async () => {
    const app = await firmApp();
    const input = { layer: 'broad' as const, text: app.text };
    expect(PreviewChecklistImport.input.parse(input)).toEqual(input);
    const preview = await previewed(app);
    expect(ApplyChecklistImport.input.parse(preview)).toMatchObject({
      layer: 'broad', items: preview.items, rewords: preview.rewords, revisions: preview.revisions,
    });
  });
});

describe('the checklist import preview against what the firm holds and what the model says', () => {
  it('names the list it replaces and the revision it was previewed against', async () => {
    const app = await firmApp();
    const held = [{ text: 'Insurance is in place' }, { text: 'The model is audited' }];
    expect((await bringIn(app.store, { layer: 'broad', name: '', items: held, file: '', fileDate: '' })).ok).toBe(true);
    const preview = await previewed(app);
    const { rev } = app.store.get().firmList[listId('broad', '')]!;
    expect(preview.target).toEqual({ id: listId('broad', ''), replaces: held.length });
    expect(preview.revisions).toEqual({ destination: rev });
  });

  it('adds a pair the model finds to those worded the same', async () => {
    const pair = { a: 5, b: 6, inAgainst: false, why: 'Asks for the same agreement' };
    const app = await firmApp({ sameMeaning: async () => ok({ pairs: [pair] }) });
    const preview = await previewed(app);
    expect(preview.duplicates).toHaveLength(REPEATS + 1);
    expect(preview.duplicates).toContainEqual(pair);
    expect(preview.asked).toEqual({ reword: 'done', same: 'done' });
  });

  it('says the duplicate check failed, rather than that it found none', async () => {
    const unreachable = async () => fail({ kind: 'unreachable' as const, message: 'Unavailable' });
    const preview = await previewed(await firmApp({ sameMeaning: unreachable }));
    expect(preview.asked.same).toBe('unreachable');
    const partly = async () => ok({ pairs: [], missed: { kind: 'failed' as const, at: [3, 4] } });
    expect((await previewed(await firmApp({ sameMeaning: partly }))).missed).toEqual([3, 4]);
  });

  it('places a line the first reading missed by reading the list again, thoroughly', async () => {
    const { lines } = pastedList();
    const first = modelReading(lines).filter(({ n }) => n !== 2);
    const app = await firmApp({
      readList: async ({ thorough }) => ok({ lines: thorough ? modelReading(lines) : first }),
    });
    const preview = await previewed(app);
    expect(app.readList.mock.calls.map(([request]) => request.thorough)).toEqual([undefined, true]);
    expect(preview.items).toHaveLength(ITEMS);
  });

  it('refuses a list in two versions before asking the model', async () => {
    const app = await firmApp();
    const id = listId('broad', '');
    const split = { [id]: { id, kind: 'firmList', versions: [{}, {}] } };
    (app.store as unknown as { set: (state: unknown) => void }).set({ ...app.store.get(), conflicts: split });
    const preview = await PreviewChecklistImport.run(app.store, { layer: 'broad', text: app.text });
    expect(preview.ok ? null : preview.error.message).toBe('The general list has two versions. Choose one first');
    expect(app.readList).not.toHaveBeenCalled();
  });

  it('refuses an empty paste when run directly', async () => {
    const app = await firmApp();
    const preview = await PreviewChecklistImport.run(app.store, { layer: 'broad', text: ' \n\t\n' });
    expect(preview.ok ? null : preview.error).toEqual({ kind: 'rejected', message: LIST_HAS_NO_ITEMS });
    expect(app.readList).not.toHaveBeenCalled();
  });
});

describe('the checklist import apply refuses positions the preview did not return', () => {
  const positions = [
    { remove: [ITEMS] }, { useReword: [ITEMS] }, { useReword: [REWORDS[0].at + 1] }, { remove: [-1] },
  ];
  it.each(positions)('refuses %o and writes nothing', async (choices) => {
    const app = await firmApp();
    const preview = await previewed(app);
    const before = operations(app.store);
    const applied = await ApplyChecklistImport.run(app.store, { ...preview, ...choices });
    expect(applied.ok ? null : applied.error).toEqual({ kind: 'rejected', message: NOT_IN_PREVIEW });
    expect(operations(app.store)).toBe(before);
  });
});

describe('the checklist import undo on a general list of 300 items and 3 deals', { timeout: 120_000 }, () => {
  /** The preview less the repeated rows, applied to the general list and every deal. */
  async function applied(app: Awaited<ReturnType<typeof firmApp>>) {
    const input = ApplyChecklistImport.input.parse({ ...(await previewed(app)), remove: repeated });
    const result = await ApplyChecklistImport.run(app.store, input);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  }

  it('is in the catalog and does not ask first', () => {
    expect(CATALOG.find((entry) => entry.name === 'UndoChecklistImport')).toBe(UndoChecklistImport);
    expect(UndoChecklistImport).toMatchObject({ kind: 'action', confirms: false });
  });

  it('takes the list and every deal\'s items back, from the ids the apply returned', async () => {
    const app = await firmApp();
    const { opIds } = await applied(app);
    expect(dealItems(app.store)).toHaveLength((ITEMS - REPEATS) * DEALS.length);
    expect(UndoChecklistImport.input.parse({ opIds })).toEqual({ opIds });
    expect(await UndoChecklistImport.run(app.store, { opIds })).toEqual(ok(undefined));
    expect(firmOf(app.store.get().firmList).lists).toEqual([]);
    expect(dealItems(app.store)).toEqual([]);
  });

  it('undoes nothing when the shared list cannot be read', async () => {
    const app = await firmApp();
    const { opIds } = await applied(app);
    const before = dealItems(app.store);
    const get = app.repo.get.bind(app.repo);
    vi.spyOn(app.repo, 'get').mockImplementation(async (kind, id) => {
      if (kind === 'firmList') throw new Error('The list read was interrupted');
      return get(kind, id);
    });
    const result = await UndoChecklistImport.run(app.store, { opIds });
    expect(refusal(result)).toEqual({ kind: 'failed', message: 'The list read was interrupted' });
    expect(dealItems(app.store)).toEqual(before);
    expect(firmOf(app.store.get().firmList).lists).toHaveLength(1);
  });

  it('undoes nothing, and says so, when the list changed since', async () => {
    const app = await firmApp();
    const { opIds } = await applied(app);
    const items = [{ text: 'Insurance is in place' }];
    const other = { layer: 'broad' as const, name: '', items, file: '', fileDate: '' };
    expect((await bringIn(app.store, other)).ok).toBe(true);
    const before = operations(app.store);
    const undone = await UndoChecklistImport.run(app.store, { opIds });
    expect(refusal(undone)).toEqual(rejected('The list has changed since, so nothing was undone'));
    expect(operations(app.store)).toBe(before);
  });

  it('names the deal whose items changed since, and takes the others back', async () => {
    const app = await firmApp();
    const { opIds } = await applied(app);
    const changed = Object.values(app.store.get().deals)[0];
    const item = Object.values(app.store.get().items).find((held) => held.dealId === changed.id)!;
    expect((await app.store.dispatch(SetItemsOff, { dealId: changed.id, off: [item.id] })).ok).toBe(true);
    const undone = await UndoChecklistImport.run(app.store, { opIds });
    expect(refusal(undone)).toEqual(rejected(`Changed since, so not undone: ${changed.name}`));
    expect(dealItems(app.store).every((held) => held.dealId === changed.id)).toBe(true);
  });

  it('undoes nothing for no ids, as an apply that wrote nothing returns none', async () => {
    const app = await firmApp();
    await applied(app);
    const before = operations(app.store);
    expect(await UndoChecklistImport.run(app.store, { opIds: [] })).toEqual(ok(undefined));
    expect(operations(app.store)).toBe(before);
  });

  it('refuses an id that names no operation, as the firm\'s checklist not undone', async () => {
    const app = await firmApp();
    const undone = await UndoChecklistImport.run(app.store, { opIds: ['op_none'] });
    expect(refusal(undone)).toEqual(rejected('Changed since, so not undone: the firm’s checklist'));
  });
});
