// @vitest-environment node
import { expectOk } from '../expectOk';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  ApplyChecklistImport, UndoChecklistImport
} from '../../src/app/actions/checklistImport';
import { ReadChecklistImport } from '../../src/app/actions/checklistRead';
import { ReviewChecklistImport } from '../../src/app/actions/checklistReview';
import { CATALOG } from '../fixtures/catalogEntries';
import { bringIn } from '../../src/app/checklistImport';
import { WORKSTREAMS } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { operations } from './dealKit';
import { checklistOmissions } from '../fixtures/checklistOmissions';
import { firmApp, dealItems, generalItems, DEALS } from './checklistImportActionsKit';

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
    expectOk(await bringIn(app.store, original));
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
