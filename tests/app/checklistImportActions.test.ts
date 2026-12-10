// @vitest-environment node
// Previewing and applying a checklist list import are actions: the preview writes nothing, the apply brings the list
// in and reports what it wrote (#1627).
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  ApplyChecklistImport, PreviewChecklistImport, UndoChecklistImport,
} from '../../src/app/actions/checklistImport';
import { ReadChecklistImport } from '../../src/app/actions/checklistRead';
import { ReviewChecklistImport } from '../../src/app/actions/checklistReview';
import { NOT_IN_PREVIEW } from '../../src/app/actions/importParts';
import { CATALOG } from '../fixtures/catalogEntries';
import { bringIn } from '../../src/app/checklistImport';
import { CreateDeal } from '../../src/app/commands/deals';
import { LIST_CHANGED_SINCE_REVIEW, LIST_HAS_NO_ITEMS, SetItemsOff } from '../../src/app/commands/checklist';
import { firmOf, listId } from '../../src/domain/checklist';
import { WORKSTREAMS } from '../../src/domain/model';
import type { LineRead } from '../../src/domain/listRead';
import { fail, ok, rejected, resultValue } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { operations, refusal } from './dealKit';
import { recoveryApp } from './recoveryKit';
import { checklistOmissions } from '../fixtures/checklistOmissions';
import { LEFT_OUT, pastedLines } from '../fixtures/pastedList';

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

describe('the checklist import actions on a general list of 300 items and 3 deals', () => {
  it('previews the items, the repeated ones and the lines left out, and writes nothing', async () => {
    const app = await firmApp();
    const before = operations(app.store);
    const preview = await previewed(app);
    expect(preview.items).toHaveLength(ITEMS);
    expect(preview.items[0]).toEqual({
      text: 'Provide the executed agreement for item 0', section: HEADING, workstream: 'Other',
    });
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
    expect((await UndoChecklistImport.run(app.store, { handle: applied.value.handle })).ok).toBe(true);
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
    expect(applied.ok && applied.value).toEqual({ handle: '', items: 0, deals: 0, missed: [] });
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
    expect(preview.ok && preview.value.items).toEqual([{ text: 'Provide the lease', workstream: 'Other' }]);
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
    expect(preview.asked).toEqual({ reword: 'done', same: 'done', workstream: 'done' });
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

describe('the checklist import undo on a general list of 300 items and 3 deals', () => {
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
    const { handle } = await applied(app);
    expect(dealItems(app.store)).toHaveLength((ITEMS - REPEATS) * DEALS.length);
    expect(UndoChecklistImport.input.parse({ handle })).toEqual({ handle });
    const undone = await UndoChecklistImport.run(app.store, { handle });
    expect(undone).toMatchObject({ ok: true, value: {
      reverted: { label: 'Checklist import', count: (ITEMS - REPEATS) * DEALS.length + 1 }, left: [],
    } });
    expect(firmOf(app.store.get().firmList).lists).toEqual([]);
    expect(dealItems(app.store)).toEqual([]);
  });

  it('undoes nothing when the shared list cannot be read', async () => {
    const app = await firmApp();
    const { handle } = await applied(app);
    const before = dealItems(app.store);
    const get = app.repo.get.bind(app.repo);
    vi.spyOn(app.repo, 'get').mockImplementation(async (kind, id) => {
      if (kind === 'firmList') throw new Error('The list read was interrupted');
      return get(kind, id);
    });
    const result = await UndoChecklistImport.run(app.store, { handle });
    expect(refusal(result)).toEqual({ kind: 'failed', message: 'The list read was interrupted' });
    expect(dealItems(app.store)).toEqual(before);
    expect(firmOf(app.store.get().firmList).lists).toHaveLength(1);
  });

  it('undoes nothing, and says so, when the list changed since', async () => {
    const app = await firmApp();
    const { handle } = await applied(app);
    const items = [{ text: 'Insurance is in place' }];
    const other = { layer: 'broad' as const, name: '', items, file: '', fileDate: '' };
    expect((await bringIn(app.store, other)).ok).toBe(true);
    const before = operations(app.store);
    const undone = await UndoChecklistImport.run(app.store, { handle });
    expect(refusal(undone)).toEqual(
      rejected('Not undone: “Import a checklist” still stands because the list changed since.'),
    );
    expect(operations(app.store)).toBe(before);
  });

  it('names the deal whose items changed since, and takes the others back', async () => {
    const app = await firmApp();
    const { handle } = await applied(app);
    const changed = Object.values(app.store.get().deals)[0];
    const item = Object.values(app.store.get().items).find((held) => held.dealId === changed.id)!;
    expect((await app.store.dispatch(SetItemsOff, { dealId: changed.id, off: [item.id] })).ok).toBe(true);
    const undone = await UndoChecklistImport.run(app.store, { handle });
    expect(undone).toMatchObject({ ok: true, value: {
      reverted: { count: (ITEMS - REPEATS) * (DEALS.length - 1) + 1 }, left: [changed.name],
    } });
    expect(dealItems(app.store).every((held) => held.dealId === changed.id)).toBe(true);
  });
});

it('round-trips a checklist read without writing', async () => {
  const { text, classifications, left, questions } = checklistOmissions();
  expect(questions).toHaveLength(2_000);
  const app = await firmApp({ readList: async () => ok({ lines: classifications }) });
  const before = operations(app.store);
  const action = CATALOG.find((entry) => entry.name === 'ReadChecklistImport');
  expect(action?.kind).toBe('action');
  if (action?.kind !== 'action') throw new Error('Read action is missing');
  const result = await action.run(app.store, { text });
  expect(result).toMatchObject(ok({
    reading: { source: { kind: 'paste', text }, reads: classifications },
    left,
  }));
  expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  expect(app.readList.mock.calls.map(([request]) => request.thorough)).toEqual([undefined, true]);
  expect(operations(app.store)).toBe(before);
});

/** The items the review must hold once 120 explicit and 30 unclassified omissions are brought in. */
/** where the stand-in model places a wording: the workstream its words name, else Other */
const placed = (text: string) => WORKSTREAMS.filter((name) => name !== 'Other')
  .find((name) => text.toLowerCase().includes(name.toLowerCase())) ?? 'Other';

function expectedItems(fixture: ReturnType<typeof checklistOmissions>) {
  return [
    ...[...fixture.questions, ...fixture.explicit.slice(0, 120)]
      .map((text) => ({ text, section: 'Diligence', workstream: placed(text) })),
    ...fixture.unclassified.slice(0, 30).map((text) => ({ text, section: 'Follow-up', workstream: placed(text) })),
  ];
}

describe('reviews selected omissions before applying a checklist', { concurrent: false, shuffle: false }, () => {
  const fixture = checklistOmissions();
  const expected = expectedItems(fixture);
  const repeat = { a: 9, b: 2000, inAgainst: false, why: 'Asks for the same record' };
  const reword = { at: 2001, text: 'Confirm satisfaction of closing condition 2' };
  const held = { text: 'Confirm satisfaction of closing condition 3', was: fixture.explicit[2] };
  let app: Awaited<ReturnType<typeof firmApp>>;
  const marks = ({ id, text, from }: ReturnType<typeof dealItems>[number]) => ({ id, text, from });
  let activeBefore: ReturnType<typeof marks>[];
  let input: Parameters<typeof ReviewChecklistImport.run>[1];
  let reviewed: Extract<Awaited<ReturnType<typeof ReviewChecklistImport.run>>, { ok: true }>['value'];
  let undoHandle: string;
  let reads = 0;
  afterAll(() => { app?.store.dispose(); });

  it('reviews the 150 chosen omissions and keeps the original checklist unchanged', async () => {
    const compare = vi.fn<NonNullable<AiService['sameMeaning']>>(async () => ok({ pairs: [repeat] }));
    app = await firmApp({
      readList: async () => {
        reads++;
        return ok({ lines: fixture.classifications });
      },
      sameMeaning: compare,
    });
    const wording = vi.fn<NonNullable<AiService['reword']>>(async () => ok([reword]));
    app.store.services.ai.reword = wording;
    const original = { layer: 'broad' as const, name: '', file: '', fileDate: '', items: [held] };
    expect((await bringIn(app.store, original)).ok).toBe(true);
    activeBefore = dealItems(app.store).map(marks);
    const read = resultValue(await ReadChecklistImport.run(app.store, { text: fixture.text }));
    const reading = JSON.parse(JSON.stringify(read.reading));
    const before = operations(app.store);
    const selected = [...fixture.left.slice(0, 120), ...fixture.left.slice(240, 270)];
    const bringInLines = selected.map(({ line }) => line);
    input = { layer: 'broad', reading, askReword: true, askSame: true };
    const action = CATALOG.find((entry) => entry.name === 'ReviewChecklistImport');
    if (action?.kind !== 'action') throw new Error('Review action is missing');
    const reviewInput = { ...input, bringIn: [...bringInLines.reverse(), 2002] };
    const result: Awaited<ReturnType<typeof ReviewChecklistImport.run>> = await action.run(app.store, reviewInput);
    reviewed = resultValue(result);
    expect(reviewed.left).toEqual([...fixture.left.slice(120, 240), ...fixture.left.slice(270)]);
    expect(reviewed.review.items).toEqual(expected);
    expect(compare.mock.calls[0][0].items).toEqual(expected.map(({ text }) => text));
    expect(wording.mock.calls[0][0].items).toEqual(expected.map(({ text }) => text));
    expect(reviewed.review.pairs).toContainEqual(repeat);
    expect(reviewed.review.rewords).toContainEqual(reword);
    expect(reviewed.review.rewords).toContainEqual({ at: 2002, text: held.text, earlier: true });
    expect(reviewed.useReword).toEqual([2002]);
    expect(JSON.parse(JSON.stringify(reviewed))).toEqual(reviewed);
    expect(operations(app.store)).toBe(before);
  });

  it('applies the chosen wording on all three deals without the removed row', async () => {
    const applied = resultValue(await ApplyChecklistImport.run(app.store, {
      ...reviewed, items: reviewed.review.items, rewords: reviewed.review.rewords,
      remove: [2000], useReword: [2001, ...reviewed.useReword],
    }));
    undoHandle = applied.handle;
    const saved = [
      ...expected.slice(0, 2000),
      { ...expected[2001], text: reword.text, was: expected[2001].text },
      { ...expected[2002], ...held },
      ...expected.slice(2003),
    ];
    expect(generalItems(app.store)).toEqual(saved);
    expect(dealItems(app.store)).toHaveLength(saved.length * DEALS.length);
  });

  it('undoes that import and can review a different omission from the held reading', async () => {
    expect(await UndoChecklistImport.run(app.store, { handle: undoHandle }))
      .toMatchObject({ ok: true, value: { left: [] } });
    expect(generalItems(app.store)).toEqual([held]);
    expect(dealItems(app.store).map(marks)).toEqual(activeBefore);
    const again = await ReviewChecklistImport.run(app.store, { ...input, bringIn: [2244] });
    expect(again.ok && again.value.review.items.at(-1)).toEqual(expected[2120]);
    expect(reads).toBe(2);
  });
});

it('captures General revisions for removals of General matches', async () => {
  const app = await firmApp();
  const held = { layer: 'broad' as const, name: '', file: '', fileDate: '' };
  const item = { text: 'Provide the executed agreement for item 3' };
  expect((await bringIn(app.store, { ...held, items: [item] })).ok).toBe(true);
  const captured = await ReadChecklistImport.run(app.store, { text: app.text });
  if (!captured.ok) throw new Error(captured.error.message);
  const input = {
    layer: 'sector' as const, name: 'Solar', reading: captured.value.reading, askSame: true, askReword: false,
  };
  const result = await ReviewChecklistImport.run(app.store, input);
  if (!result.ok) throw new Error(result.error.message);
  const reviewed = result.value;
  expect(reviewed.review.pairs).toContainEqual({
    a: 3, b: 0, inAgainst: true, why: 'Worded the same as in the general list',
  });
  expect(reviewed.revisions).toEqual({ destination: null, general: app.store.get().firmList[listId('broad', '')].rev });
  expect((await bringIn(app.store, { ...held, items: [{ text: 'Confirm the insurance coverage' }] })).ok).toBe(true);
  const before = operations(app.store);
  const apply = { ...reviewed, items: reviewed.review.items, remove: [3] };
  expect(refusal(await ApplyChecklistImport.run(app.store, apply))?.message).toBe(LIST_CHANGED_SINCE_REVIEW);
  expect(operations(app.store)).toBe(before);
  const again = await ReviewChecklistImport.run(app.store, input);
  expect(again.ok && again.value.revisions).toEqual({ destination: null });
  if (!again.ok) throw new Error(again.error.message);
  const sector = { ...held, layer: input.layer, name: input.name, items: [item] };
  expect((await bringIn(app.store, sector)).ok).toBe(true);
  const stale = { ...again.value, items: again.value.review.items };
  const written = operations(app.store);
  expect(refusal(await ApplyChecklistImport.run(app.store, stale))?.message).toBe(LIST_CHANGED_SINCE_REVIEW);
  expect(operations(app.store)).toBe(written);
});

it('refuses repeated classifications and lines outside the omissions before asking for review', async () => {
  const app = await firmApp();
  const reword = vi.spyOn(app.store.services.ai, 'reword');
  const reading = { source: { kind: 'paste' as const, text: 'Section\n\nPlaced\nOmitted' }, reads: [
    { n: 1, k: 'section' as const }, { n: 3, k: 'item' as const },
  ] };
  const input = { layer: 'broad' as const, reading, askSame: true, askReword: true };
  for (const line of [1, 2, 3, 5]) {
    expect(refusal(await ReviewChecklistImport.run(app.store, { ...input, bringIn: [line] }))).toBeDefined();
  }
  for (const classification of [reading.reads[0], { n: 5, k: 'left' as const }]) {
    const malformed = { ...reading, reads: [...reading.reads, classification] };
    expect(refusal(await ReviewChecklistImport.run(app.store, { ...input, reading: malformed }))).toBeDefined();
  }
  expect(reword).not.toHaveBeenCalled();
});

it('returns exact pasted lines when every line is left out', async () => {
  const app = await firmApp({ readList: async () => ok({ lines: [] }) });
  const lines = pastedLines();
  const result = await ReadChecklistImport.run(app.store, { text: lines.join('\n') });
  if (!result.ok) throw new Error(result.error.message);
  const left = lines.flatMap((text, i) => text ? [{ line: i + 1, text }] : []);
  expect(result.value.left).toEqual(left);
  expect(result.value.left.filter(({ text }) => LEFT_OUT.includes(text)).map(({ text }) => text)).toEqual(LEFT_OUT);
  expect(app.readList).toHaveBeenCalledTimes(2);
});
