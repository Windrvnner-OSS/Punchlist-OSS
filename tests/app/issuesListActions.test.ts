// @vitest-environment node
// Previewing and applying an issues list are actions: the preview writes no operation, the apply reports what it did
// (#1627).
import { expectOk } from '../expectOk';
import { chained } from '../../src/domain/errors';
import { describe, expect, it, vi } from 'vitest';
import { NOT_IN_PREVIEW } from '../../src/app/actions/importParts';
import { ApplyIssuesList, PreviewIssuesList } from '../../src/app/actions/issuesList';
import { CATALOG } from '../fixtures/catalogEntries';
import { NOTHING_TO_IMPORT } from '../../src/app/commands/importQuestions';
import { DeleteFinding } from '../../src/app/commands/findings';
import { Undo } from '../../src/app/commands/undo';
import { sha256 } from '../../src/domain/sha256';
import { docIdFor } from '../../src/domain/documentId';
import type { Store } from '../../src/app/store';
import { dealFindings } from '../../src/app/state';
import { fail, notFound, ok, rejected, resultValue } from '../../src/domain/result';
import type { AiService, DocumentService, IssuePoint } from '../../src/ports';
import { freshStore, make, largeDeal, operations, refusal } from './dealKit';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const DOC = { docId: 'doc_sponsorlist14', doc: 'Sponsor issues list.txt' };
const POINTS = 120;
const REPEAT_EXISTING = 40;
const REPEAT_EARLIER = 10;
const FIRST_EARLIER_REPEAT = 100;
const FIRST_REPEATED = 40;

/** 120 points: the first 40 repeat existing findings, points 100 to 109 repeat points 40 to 49, the rest are new. */
const pointsFor = (titles: Map<string, string>): IssuePoint[] => Array.from({ length: POINTS }, (_, index) => {
  const point: IssuePoint = {
    n: String(index + 1), title: `Sponsor point ${index}`, workstream: 'Legal',
    text: `The sponsor asks the borrower to address diligence point ${index} before closing.`,
  };
  if (index < REPEAT_EXISTING) point.same = { finding: titles.get(`Finding ${index}`)! };
  if (index >= FIRST_EARLIER_REPEAT && index < FIRST_EARLIER_REPEAT + REPEAT_EARLIER) {
    point.same = { point: index - FIRST_EARLIER_REPEAT + FIRST_REPEATED };
  }
  return point;
});

/** A large deal whose model service reads the 120 points and whose documents service attaches the list. */
async function listDeal(overrides: { issuesList?: AiService['issuesList'] } = {}) {
  const made = make();
  const dealId = await largeDeal(made);
  const titles = new Map(dealFindings(made.store.get(), dealId).map(({ id, title }) => [title, id]));
  const points = pointsFor(titles);
  const issuesList = vi.fn<NonNullable<AiService['issuesList']>>(overrides.issuesList ?? (async () => ok({ points })));
  made.store.services.ai.issuesList = issuesList;
  const attach = vi.fn<DocumentService['attach']>(async (_dealId, { name, bytes }) =>
    ok({ doc: name, docId: docIdFor(sha256(bytes)) }));
  made.store.services.docs.attach = attach;
  made.store.services.docs.places = async (_dealId, id) =>
    ok(id === DOC.docId ? [{ name: DOC.doc, folder: '' }] : []);
  return { ...made, dealId, points, issuesList, attach };
}

const listed = (store: Store, dealId: string) => dealFindings(store.get(), dealId)
  .filter((finding) => finding.onLists?.some((mark) => mark.doc === DOC.docId));

async function previewList(store: Store, dealId: string) {
  const text = 'the pasted list';
  const first = resultValue(await PreviewIssuesList.run(store, { dealId, text }));
  const rows = [...first.items];
  for (let page = 2; page <= first.pages; page++) {
    rows.push(...resultValue(await PreviewIssuesList.run(store, { dealId, text, page })).items);
  }
  return { doc: first.doc, rows };
}

describe('the issues list actions in the catalog', () => {
  it('are both in the catalog and neither asks first', () => {
    expect(CATALOG.find((entry) => entry.name === 'PreviewIssuesList')).toBe(PreviewIssuesList);
    expect(CATALOG.find((entry) => entry.name === 'ApplyIssuesList')).toBe(ApplyIssuesList);
    expect(PreviewIssuesList).toMatchObject({ kind: 'action', confirms: false });
    expect(ApplyIssuesList).toMatchObject({ kind: 'action', confirms: false });
  });
});

describe('the issues list actions on a deal of 150 findings and a list of 120 points', { timeout: 120_000 }, () => {
  it('previews which points join a finding and which make one, and writes no operation', async () => {
    const { store, dealId, points, attach } = await listDeal();
    const before = operations(store);
    const { rows } = await previewList(store, dealId);
    expect(attach).not.toHaveBeenCalled();
    expect(rows).toMatchObject(points);
    const joined = rows.filter(({ destination, n }) => destination.findingId || destination.point !== n);
    expect(joined).toHaveLength(REPEAT_EXISTING + REPEAT_EARLIER);
    expect(operations(store)).toBe(before);
    expect(listed(store, dealId)).toEqual([]);
  });

  it('applies the preview: created and joined are what the records show, and the model is not asked', async () => {
    const { store, dealId, issuesList } = await listDeal();
    const { doc, rows: points } = await previewList(store, dealId);
    const joined = REPEAT_EXISTING + REPEAT_EARLIER;
    const fresh = POINTS - joined;
    const findingsBefore = new Set(dealFindings(store.get(), dealId).map(({ id }) => id));
    issuesList.mockClear();
    const applied = await ApplyIssuesList.run(store, { dealId, doc, points });
    expect(issuesList).not.toHaveBeenCalled();
    if (!applied.ok) throw chained(applied.error.message, applied.error);
    expect(applied.value).toMatchObject({ created: fresh, joined });
    expect(store.get().ops[applied.value.opId!]).toBeDefined();
    const made = dealFindings(store.get(), dealId).filter(({ id }) => !findingsBefore.has(id));
    expect(made).toHaveLength(applied.value.created);
    const marked = dealFindings(store.get(), dealId).filter(({ onLists }) => onLists?.length);
    expect(marked.filter(({ id }) => findingsBefore.has(id))).toHaveLength(REPEAT_EXISTING);
    expect(marked.flatMap(({ onLists }) => onLists!).filter(({ doc: id }) => id === doc.docId)).toHaveLength(POINTS);
    const repeated = made.filter(({ onLists }) => onLists!.length === 2);
    expect(repeated).toHaveLength(REPEAT_EARLIER);
  });

  it('a later preview page shows the findings that received the issues after applying', async () => {
    const { store, dealId } = await listDeal();
    const source = { dealId, text: 'the pasted list' };
    const { doc, rows } = await previewList(store, dealId);
    const applied = resultValue(await ApplyIssuesList.run(store, { dealId, doc, points: rows }));
    expect(applied.created).toBeGreaterThan(0);
    const page = resultValue(await PreviewIssuesList.run(store, { ...source, page: 2 }));
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every(({ destination }) => destination.findingId)).toBe(true);
  });

  it('undoes an apply: the findings it made go and its marks come off', async () => {
    const { store, dealId, points } = await listDeal();
    const before = dealFindings(store.get(), dealId).map(({ id, onLists }) => [id, onLists]);
    const applied = await ApplyIssuesList.run(store, { dealId, doc: DOC, points });
    if (!applied.ok) throw chained(applied.error.message, applied.error);
    expect(listed(store, dealId).length).toBeGreaterThan(0);
    expect(refusal(await store.dispatch(Undo, { opId: applied.value.opId! }))).toBeNull();
    expect(listed(store, dealId)).toEqual([]);
    expect(dealFindings(store.get(), dealId).map(({ id, onLists }) => [id, onLists])).toEqual(before);
  });

  it('makes a finding of a point whose repeated finding was deleted since, counting what it wrote', async () => {
    const { store, dealId } = await listDeal();
    const { doc, rows: points } = await previewList(store, dealId);
    const joined = REPEAT_EXISTING + REPEAT_EARLIER;
    const fresh = POINTS - joined;
    const repeated = points[0].same as { finding: string };
    expect(refusal(await store.dispatch(DeleteFinding, { dealId, findingId: repeated.finding }))).toBeNull();
    const findingsBefore = new Set(dealFindings(store.get(), dealId).map(({ id }) => id));
    const applied = await ApplyIssuesList.run(store, { dealId, doc, points });
    if (!applied.ok) throw chained(applied.error.message, applied.error);
    // the review's counts were made with the finding there; the apply's are what it wrote
    expect(applied.value).toMatchObject({ created: fresh + 1, joined: joined - 1 });
    const made = dealFindings(store.get(), dealId).filter(({ id }) => !findingsBefore.has(id));
    expect(made).toHaveLength(applied.value.created);
    expect(made.filter(({ onLists }) => onLists![0].n === points[0].n)).toHaveLength(1);
    expect(dealFindings(store.get(), dealId).filter(({ id, onLists }) => findingsBefore.has(id)
      && onLists?.length)).toHaveLength(applied.value.joined
      - REPEAT_EARLIER);
  });

  it('keeps a separate point as its own finding, in both lists of the preview', async () => {
    const { store, dealId, points } = await listDeal();
    const findingsBefore = new Set(dealFindings(store.get(), dealId).map(({ id }) => id));
    const applied = await ApplyIssuesList.run(store, { dealId, doc: DOC, points, separate: [0, 100] });
    if (!applied.ok) throw chained(applied.error.message, applied.error);
    const fresh = POINTS - REPEAT_EXISTING - REPEAT_EARLIER;
    expect(applied.value).toMatchObject({ created: fresh + 2, joined: REPEAT_EXISTING + REPEAT_EARLIER - 2 });
    const made = dealFindings(store.get(), dealId).filter(({ id }) => !findingsBefore.has(id));
    expect(made).toHaveLength(applied.value.created);
    const own = made.filter(({ onLists }) => ['1', '101'].includes(onLists![0].n));
    expect(own).toHaveLength(2);
  });

  it('counts as joined only the marks it wrote, when the list comes again with two new points', async () => {
    const { store, dealId, points } = await listDeal();
    expectOk(await ApplyIssuesList.run(store, { dealId, doc: DOC, points }));
    const marksBefore = listed(store, dealId).flatMap(({ onLists }) => onLists!).length;
    const added = { n: String(POINTS + 1), title: 'Sponsor point new', workstream: 'Legal', text: 'A new point.' };
    const repeat = { ...added, n: String(POINTS + 2), text: 'The new point again.', same: { point: POINTS } };
    const applied = await ApplyIssuesList.run(store, { dealId, doc: DOC, points: [...points, added, repeat] });
    // the 120 points already on their findings write nothing; the new point makes a finding and its repeat joins it
    expect(applied.ok && applied.value).toMatchObject({ created: 1, joined: 1 });
    expect(listed(store, dealId).flatMap(({ onLists }) => onLists!)).toHaveLength(marksBefore + 2);
  });

  it('reports nothing written, and no operation, when the same list is applied again', async () => {
    const { store, dealId, points } = await listDeal();
    const first = await ApplyIssuesList.run(store, { dealId, doc: DOC, points });
    expect(first.ok && first.value).toMatchObject({ created: POINTS - REPEAT_EXISTING - REPEAT_EARLIER });
    const operationsBefore = operations(store);
    const findingsBefore = dealFindings(store.get(), dealId).length;
    const again = await ApplyIssuesList.run(store, { dealId, doc: DOC, points });
    expect(again.ok && again.value).toMatchObject({ created: 0, joined: 0 });
    expect(again.ok && again.value.opId).toBeUndefined();
    expect(operations(store)).toBe(operationsBefore);
    expect(dealFindings(store.get(), dealId)).toHaveLength(findingsBefore);
  });

  it('takes the preview\'s own output as the apply\'s input, and refuses a paste of no words', async () => {
    const { store, dealId } = await listDeal();
    const { doc, rows: points } = await previewList(store, dealId);
    expect(points.filter((point) => point.same)).toHaveLength(REPEAT_EXISTING + REPEAT_EARLIER);
    const parsed = ApplyIssuesList.input.parse({ dealId, doc, points });
    expect(parsed).toMatchObject({ points: points.map(({ destination: _target, waiting: _wait, ...point }) => point) });
    expect(PreviewIssuesList.input.safeParse({ dealId, text: '' })).toMatchObject({ success: false });
    const blank = PreviewIssuesList.input.safeParse({ dealId, text: ' \n ' });
    expect(!blank.success && blank.error.issues[0].message).toBe('Nothing to import');
    expect(refusal(await PreviewIssuesList.run(store, { dealId, text: ' ' }))).toEqual(rejected(NOTHING_TO_IMPORT));
  });

  it('refuses no points with the command\'s text, as the other applies refuse nothing, writing nothing', async () => {
    const { store, dealId } = await listDeal();
    const before = operations(store);
    const applied = await ApplyIssuesList.run(store, { dealId, doc: DOC, points: [] });
    expect(refusal(applied)).toEqual(rejected(NOTHING_TO_IMPORT));
    expect(operations(store)).toBe(before);
  });

  it.each([
    ['a point to keep separate past the list\'s end', (points: IssuePoint[]) => ({ points, separate: [POINTS] })],
    ['a point that repeats a later point', (points: IssuePoint[]) => ({ points: points.map((point, at) =>
      (at === 0 ? { ...point, same: { point: 1 } } : point)) })],
  ])('refuses %s, writing nothing', async (_case, choose) => {
    const { store, dealId, points } = await listDeal();
    const before = operations(store);
    const applied = await ApplyIssuesList.run(store, { dealId, doc: DOC, ...choose(points) });
    expect(refusal(applied)).toEqual(rejected(NOT_IN_PREVIEW));
    expect(operations(store)).toBe(before);
    expect(listed(store, dealId)).toEqual([]);
  });

  it('refuses with the service\'s own error and writes nothing when reading the list fails', async () => {
    const { store, dealId } = await listDeal({ issuesList: async () => fail(rejected('The model service is busy')) });
    const before = operations(store);
    const preview = await PreviewIssuesList.run(store, { dealId, text: 'the pasted list' });
    expect(refusal(preview)).toMatchObject({ message: 'The model service is busy' });
    expect(operations(store)).toBe(before);
  });
});

describe('the issues list actions on a store that has not loaded the deal', () => {
  /** A second window over the same records: it has booted but loaded no deal. */
  async function reopened() {
    const { store, dealId, points, attach } = await listDeal();
    const window = await freshStore(store, dealId);
    return { window, dealId, points, attach };
  }

  it('load the deal first, then preview and apply', async () => {
    const { window, dealId, points } = await reopened();
    const preview = await PreviewIssuesList.run(window, { dealId, text: 'the pasted list' });
    expect(preview.ok && preview.value.total).toBe(POINTS);
    expect(window.get().dealLoad[dealId]).toBe('loaded');
    const applied = await ApplyIssuesList.run(window, { dealId, doc: DOC, points });
    expect(applied.ok && applied.value.joined).toBe(REPEAT_EXISTING + REPEAT_EARLIER);
  });

  it('refuse a deal that is not there', async () => {
    const { window, points, attach } = await reopened();
    const unknown = await PreviewIssuesList.run(window, { dealId: 'deal_unknown', text: 'a list' });
    expect(refusal(unknown)).toMatchObject({ kind: notFound('Deal not found', 'deal_unknown').kind });
    expect(attach).not.toHaveBeenCalled();
    const refused = await ApplyIssuesList.run(window, { dealId: 'deal_unknown', doc: DOC, points });
    expect(refusal(refused)).toMatchObject({ kind: notFound('Deal not found', 'deal_unknown').kind });
  });
});
