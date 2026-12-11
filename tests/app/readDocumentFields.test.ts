// Documents and families carry every place, each draft's date and the cached-source state (step 3 of the CLI plan).
import { expectOk } from '../expectOk';
import { describe, expect, it } from 'vitest';
import { ListFamilies } from '../../src/app/actions/readFamilies';
import { GetDocument, ListDocuments } from '../../src/app/actions/readDocuments';
import { ok } from '../../src/domain/result';
import type { DocListing, DraftFamily, DraftRef } from '../../src/ports';
import { emptyDeal, make } from './dealKit';

const DOCS = 60;
/** The PC's store holds the files of documents 0 and 1 (see `cached` below). */
const listing = (index: number): DocListing => ({ docId: `d_${index}`, name: `Agreement ${index}.pdf`, folder: 'A' });

/** Each document sits in `1 + index % 3` folders. */
const places = async (_deal: string, docId: string) => {
  const index = Number(docId.slice(2));
  const name = `Agreement ${index}.pdf`;
  return ok(Array.from({ length: 1 + (index % 3) }, (_, at) => ({ folder: `Folder ${at}`, name })));
};

async function sample() {
  const drafts = async (_deal: string, docId: string): Promise<ReturnType<typeof ok<DraftRef[]>>> => ok([
    { doc: 'v1.pdf', docId: `${docId}`, date: '2026-03-01', folder: 'Drafts' },
    { doc: 'v0.pdf', docId: `${docId}_old`, date: null, folder: 'Old', gone: true },
  ]);
  const made = make({ docs: {
    list: async () => ok(Array.from({ length: DOCS }, (_, index) => listing(index))),
    places,
    drafts,
    cached: async () => ok(['d_0', 'd_1']),
  } });
  const dealId = await emptyDeal(made);
  return { made, dealId };
}

describe('document places and cached state', () => {
  it('lists every place of each document on the page and whether its file is cached', async () => {
    const { made, dealId } = await sample();
    const result = await ListDocuments.run(made.store, ListDocuments.input.parse({ deal: dealId }));
    expectOk(result);
    if (!result.ok) return;
    const rows = result.value.items;
    expect(rows.map((row) => row.places.length)).toEqual(rows.map((_, index) => 1 + (index % 3)));
    expect(rows.filter((row) => row.cached).map((row) => row.docId)).toEqual(['d_0', 'd_1']);
  });

  it('reads one document with its places, cached state and its drafts with their dates', async () => {
    const { made, dealId } = await sample();
    const result = await GetDocument.run(made.store, GetDocument.input.parse({ deal: dealId, document: 'd_5' }));
    expectOk(result);
    if (!result.ok) return;
    expect(result.value.places).toHaveLength(3);
    expect(result.value.cached).toBe(false);
    expect(result.value.drafts.map((draft) => [draft.docId, draft.date, draft.gone ?? false]))
      .toEqual([['d_5', '2026-03-01', false], ['d_5_old', null, true]]);
  });

  it('reads a document the data room no longer lists, as a citation in a chat can still name it', async () => {
    const known = (docId: string) => docId === 'd_gone';
    const made = make({ docs: {
      list: async () => ok([]),
      places: async (_deal: string, docId: string) => ok(
        known(docId) ? [{ folder: 'Archive', name: 'Old SPA.pdf' }] : []),
      drafts: async (_deal: string, docId: string) => ok(known(docId)
        ? [{ doc: 'Old SPA.pdf', docId, date: null, folder: 'Archive', gone: true }] : []),
      cached: async () => ok([]),
    } });
    const dealId = await emptyDeal(made);
    const read = (document: string) => GetDocument.run(made.store, GetDocument.input.parse({ deal: dealId, document }));
    const gone = await read('d_gone');
    expect(gone.ok && [gone.value.doc, gone.value.places.length, gone.value.drafts.length])
      .toEqual(['Old SPA.pdf', 1, 1]);
    expect((await read('d_nowhere')).ok).toBe(false);
  });

  it('gives each draft of a family its date and place, and only the asked document when one is named', async () => {
    const held: DraftFamily[] = Array.from({ length: 30 }, (_, group) => ({
      name: `Family ${group}`,
      mode: 'auto' as const,
      drafts: [
        { docId: `d_${group}`, path: `Room/v1.pdf`, current: true, gone: false, clues: [] },
        { docId: `d_${group}_old`, path: `Room/v0.pdf`, current: false, gone: true, clues: [] },
      ],
    }));
    const { made, dealId } = await sample();
    made.store.services.docs.families = async () => ok({ families: held, problems: [] });
    const all = await ListFamilies.run(made.store, ListFamilies.input.parse({ deal: dealId }));
    expect(all.ok && all.value.families[0].drafts.map((draft) => draft.date)).toEqual(['2026-03-01', null]);
    const one = await ListFamilies.run(made.store, ListFamilies.input.parse({ deal: dealId, document: 'd_7_old' }));
    expect(one.ok && one.value.families.map((family) => family.name)).toEqual(['Family 7']);
  });
});
