// @vitest-environment node
import { withEvidenceDocs } from './evidenceDocsKit';
import { expectOk } from '../expectOk';
import { deepStrictEqual } from 'node:assert';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { treeKit } from '../../src/backend/agentTreeKit';
import { nodeAi, type AiDocs } from '../../src/backend/ai';
import type { DocRecord } from '../../src/backend/documents';
import type { LinkRead } from '../../src/backend/familyLinks';
import { automaticFamilies } from '../../src/backend/families';
import { ATTACHED, attachedRoomFor, shownPath } from '../../src/backend/roomPath';
import {
  kindLinks, pathMemo, sameKindLinks, sameSnapshot, searchMemo, snapshotOf, wordsMemo,
} from '../../src/backend/searchMemo';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { countPages, wordIndex } from '../../src/backend/wordIndex';
import { searchTerms } from '../../src/domain/words';
import { Mem, memRepo } from '../adapters/memRepo';
import { deal, setup, val } from './reviewKit';

vi.mock('../../src/backend/agentTreeKit', { spy: true });
vi.mock('../../src/backend/families', { spy: true });
vi.mock('../../src/backend/roomPath', { spy: true });
vi.mock('../../src/domain/words', { spy: true });

function record(index: number, name: string, extra: Partial<DocRecord> = {}): DocRecord {
  return { docId: `doc_${index}`, folder: '/fixtures/VDR', rel: name, name, size: 1, hash: 'hash', ...extra };
}

it('path memo returns the same value for equal inputs without recomputing', () => {
  const derive = vi.fn(shownPath);
  const path = pathMemo(derive);
  const doc = record(1, 'Agreement.pdf');
  expect(path(doc, '')).toBe('VDR/Agreement.pdf');
  expect(path({ ...doc }, '')).toBe('VDR/Agreement.pdf');
  expect(derive).toHaveBeenCalledTimes(1);
});

it('path memo recomputes when any input changes', () => {
  const derive = vi.fn(shownPath);
  const path = pathMemo(derive);
  const doc = record(1, 'Agreement.pdf', { folder: ATTACHED, rel: 'deal/install/file.pdf' });
  expect(path(doc, 'Attachments')).toBe('Attachments/Agreement.pdf');
  doc.name = 'Renamed.pdf';
  expect(path(doc, 'Attachments')).toBe('Attachments/Renamed.pdf');
  doc.rel = 'deal/other/file.pdf';
  expect(path(doc, 'Attachments')).toBe('Attachments/Renamed.pdf');
  expect(path(doc, 'Attachments (in the app)')).toBe('Attachments (in the app)/Renamed.pdf');
  doc.folder = '/fixtures/VDR';
  expect(path(doc, '')).toBe('VDR/deal/other/file.pdf');
  expect(derive).toHaveBeenCalledTimes(5);
});

it('only caches paths for documents in the latest full snapshot', () => {
  const search = searchMemo();
  const path = search.whereIn('deal', () => 'Attachments');
  const current = record(1, 'Live.pdf');
  const removed = record(2, 'Removed.pdf');
  path(removed);
  search.fullSnapshot('deal', [current]);
  vi.mocked(shownPath).mockClear();
  path(removed);
  path(removed);
  path(current);
  path(current);
  expect(vi.mocked(shownPath).mock.calls.map(([doc]) => doc.name)).toEqual(['Removed.pdf', 'Removed.pdf', 'Live.pdf']);
});

it('words memo returns the same value for equal inputs without recomputing', () => {
  const derive = vi.fn((text: string) => new Set(searchTerms(text)));
  const words = wordsMemo(derive);
  const shorts = new Map<string, string[]>();
  const saved = words('named', 'doc', ['VDR', 'Agreement'], shorts);
  expect(saved).toEqual(new Set(['vdr', 'agreement']));
  expect(words('named', 'doc', ['VDR', 'Agreement'], shorts)).toBe(saved);
  expect(derive).toHaveBeenCalledTimes(1);
});

it('words memo recomputes when any input changes', () => {
  const derive = vi.fn((text: string) => new Set(searchTerms(text)));
  const words = wordsMemo(derive);
  const shorts = new Map<string, string[]>();
  const parts = ['VDR', 'Agreement'];
  words('named', 'doc', parts, shorts);
  parts[0] = 'Archive';
  expect(words('named', 'doc', parts, shorts)).toEqual(new Set(['archive', 'agreement']));
  words('named', 'doc', [...parts, 'Appendix'], shorts);
  words('named', 'doc', [...parts, 'Appendix'], new Map());
  words('told', 'doc', parts, shorts);
  words('named', 'other-doc', parts, shorts);
  expect(derive).toHaveBeenCalledTimes(6);
});

it('a snapshot notices a name-only or copies-only change, and nothing else', () => {
  const copy = { folder: '/fixtures/Other', rel: 'Agreement.pdf', name: 'Agreement.pdf' };
  const doc = record(1, 'Agreement.pdf', { copies: [copy] });
  const snapshot = snapshotOf([doc]);
  expect(sameSnapshot(snapshot, [{ ...doc }])).toBe(true);
  expect(sameSnapshot(snapshot, [{ ...doc, name: 'Renamed.pdf' }])).toBe(false);
  expect(sameSnapshot(snapshot, [{ ...doc, copies: [{ ...doc.copies![0], rel: 'Moved.pdf' }] }])).toBe(false);
  expect(sameSnapshot(snapshot, [{ ...doc, copies: [] }])).toBe(false);
  expect(sameSnapshot(snapshot, [doc, record(2, 'More.pdf')])).toBe(false);
});

it('kind links notice a revision-only change', () => {
  const read = (rev: number): LinkRead => ({
    link: {
      docId: 'doc_1', id: 'link-1', rev, mode: 'linked', family: 'agreement', current: false, dealId: 'deal',
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    },
    inConflict: false,
  });
  const saved = kindLinks([read(1)]);
  expect(sameKindLinks(saved, [read(1)])).toBe(true);
  expect(sameKindLinks(saved, [read(2)])).toBe(false);
});

function searchFixture(size: number) {
  const records = [
    record(1, 'Power Purchase Agreement v1.pdf', { summary: 'Revenue', words: ['offtake'] }),
    record(2, 'Power Purchase Agreement v2.pdf', { summary: 'Revenue forecast', words: ['generation'] }),
    record(3, 'Permits.pdf', { folder: ATTACHED, rel: 'deal/install/file.pdf', words: ['license'] }),
    ...Array.from({ length: size - 3 }, (_, index) => record(index + 4, `Schedule ${index}.pdf`, {
      rel: `Appendices/Box ${index % 20}/Schedule ${index}.pdf`, summary: `Forecast for schedule ${index}`,
    })),
  ];
  const other = [record(1, 'Revenue.pdf', { summary: 'Offtake' })];
  const index = wordIndex(new Mem());
  index.add('deal', records[1].docId, countPages(['Generation forecast']));
  const docs: AiDocs = withEvidenceDocs({
    wordIndex: index,
    records: (dealId) => dealId === 'deal' ? records : other,
    attachedRoom: (dealId) => attachedRoomFor(docs.records(dealId)),
    wanted: async () => [],
  });
  const links = records.slice(0, 2).map(({ docId }): LinkRead => ({
    link: {
      docId, id: `link-${docId}`, rev: 1, mode: 'linked', family: 'agreement', current: false, dealId: 'deal',
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    },
    inConflict: false,
  }));
  const service = new StandInService(async () => {
    throw new Error('Search ranking must not call a model');
  });
  const keeper = new StoreKeeper(service, new Mem());
  const fresh = () => nodeAi({ docs, service, keeper, repo: memRepo(), linksNow: (id) => id === 'deal' ? links : [] });
  return { records, links, fresh };
}

it('a warm find does not derive families or tokenize documents again', async () => {
  const { records } = searchFixture(1_000);
  const fixture = setup(() => ({ items: [] }), { d1: records }, {
    checklist: () => ({ broad: [{ id: 'c1', text: 'Check revenue' }], product: [], sector: [] }),
    agent: (_call, turn) => turn === 1
      ? { tool: 'find', query: 'offtake' }
      : { items: [{ id: 'c1', result: 'gap', need: 'Revenue records' }] },
  });
  await deal(fixture.repo);
  vi.mocked(treeKit).mockClear();
  val(await fixture.ai.firstPass('d1'));
  const tree = vi.mocked(treeKit).mock.results.at(-1)?.value;
  expect(tree).toBeDefined();
  vi.mocked(automaticFamilies).mockClear();
  treeKit(...vi.mocked(treeKit).mock.lastCall!);
  expect(automaticFamilies).not.toHaveBeenCalled();
  expect(tree!.find('offtake').length).toBeGreaterThan(0);
  vi.mocked(automaticFamilies).mockClear();
  vi.mocked(searchTerms).mockClear();
  expect(tree!.find('revenue').length).toBeGreaterThan(0);
  expect(automaticFamilies).not.toHaveBeenCalled();
  expect(vi.mocked(searchTerms).mock.calls).toEqual([['revenue']]);
});

it('regroups ranked results after family link edits', async () => {
  const { records, links, fresh } = searchFixture(4);
  const [first, draft, , middle] = records;
  for (const [doc, name] of [[first, 'Alpha.pdf'], [draft, 'Zulu.pdf'], [middle, 'Middle.pdf']] as const) {
    doc.name = name;
    doc.rel = name;
    doc.summary = 'Curtailment';
  }
  const ai = fresh();
  const order = async () => val(await ai.rankDocuments!('deal', 'curtailment')).items.map(({ docId }) => docId);
  expect(await order()).toEqual([first.docId, draft.docId, middle.docId]);
  links[0].link.mode = 'alone';
  links[0].link.rev++;
  expect(await order()).toEqual([first.docId, middle.docId, draft.docId]);
  links[0].link.mode = 'linked';
  expect(await order()).toEqual([first.docId, draft.docId, middle.docId]);
  links[0].inConflict = true;
  expect(await order()).toEqual([first.docId, middle.docId, draft.docId]);
});

function searchEdits({ records, links }: ReturnType<typeof searchFixture>) {
  const [edited, draft] = records;
  return [
    { label: 'initial ranking', edit: () => {} },
    { label: 'summary edit', edit: () => { edited.summary = 'Cashflow'; } },
    { label: 'name edit', edit: () => { edited.name = 'Metering.pdf'; } },
    { label: 'word edit', edit: () => { edited.words![0] = 'licensing'; } },
    { label: 'folder edit', edit: () => { draft.folder = '/fixtures/Attachments'; } },
    { label: 'link edit', edit: () => { links[0].link.mode = 'alone'; links[0].link.rev++; } },
    { label: 'link conflict', edit: () => { links[0].inConflict = true; } },
    { label: 'document removal', edit: () => { records.splice(2, 1); } },
  ];
}

for (const [size, count] of [[1_000, 50], [2_000, 200]]) {
  describe(`keeps fresh-instance ranking across edits to ${size} documents and ${count} queries`, {
    concurrent: false, shuffle: false,
  }, () => {
    const fixture = searchFixture(size);
    const { fresh } = fixture;
    const ai = fresh();
    const queries = ['revenue', 'generation', 'offtake', 'licensing', 'permits', 'ppa', 'cashflow', 'metering', 'app'];
    for (const { label, edit } of searchEdits(fixture)) {
      describe(label, { concurrent: false, shuffle: false }, () => {
        let clean: ReturnType<typeof fresh>;
        beforeAll(async () => {
          edit();
          clean = fresh();
          expect(await ai.rankDocuments!('other', 'revenue')).toEqual(await clean.rankDocuments!('other', 'revenue'));
        });
        // Each group uses the same warm instance and the same new comparator for this revision.
        for (let start = 0; start < count; start += 25) {
          it(`returns the exact ranking for queries ${start + 1} to ${start + 25}`, async () => {
            for (let index = start; index < start + 25; index++) {
              const query = queries[index] ?? `${index}`;
              const actual = await ai.rankDocuments!('deal', query);
              expectOk(actual);
              deepStrictEqual(actual, await clean.rankDocuments!('deal', query));
            }
          });
        }
      });
    }
  });
}

it('does not rank a closed-folder search when the room has no closed folders', () => {
  const { records } = searchFixture(2_000);
  const rank = vi.fn(() => records);
  const tree = treeKit({
    dealId: 'deal', records, shut: new Map(), clean: new Map(), where: ({ rel }) => rel,
    attachedRoom: 'Attachments', rank,
  });
  expect(tree.find('offtake')).toHaveLength(2_000);
  expect(tree.closed('offtake')).toEqual([]);
  expect(rank).toHaveBeenCalledTimes(1);
});
