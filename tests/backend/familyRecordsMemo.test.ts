// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { type DocLine, nodeDocuments, type DocRecord } from '../../src/backend/documents';
import type { LinkRead } from '../../src/backend/familyLinks';
import { familyFingerprint } from '../../src/backend/familyRound';
import { cleanFamilyDecision } from '../../src/backend/familySettlement';
import { automaticFamilies } from '../../src/backend/families';
import { familyDraftRefs, familyListing } from '../../src/backend/familyClues';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { Mem } from '../adapters/memRepo';
import { searchMemo } from '../../src/backend/searchMemo';
import { ATTACHED } from '../../src/backend/roomPath';
import { clock, tmp, val } from './docsKit';

vi.mock('../../src/backend/families', { spy: true });
const build = vi.mocked(automaticFamilies);
beforeEach(() => {
  build.mockClear();
});

const folder = '/Room';
const first = {
  docId: 'one', folder, name: 'SPA 2024-01-01.pdf', rel: 'SPA 2024-01-01.pdf', hash: 'first', size: 1,
  relations: { same: ['two'], reason: 'Revision' },
};
const second = { docId: 'two', folder, name: 'SPA 2024-02-01.pdf', rel: 'SPA 2024-02-01.pdf', hash: 'second', size: 1 };

function fixture(linksNow?: (dealId: string) => LinkRead[] | null) {
  const shared = new Mem();
  const root = tmp();
  const append = (dealId: string, data: Omit<DocLine, 'v' | 'pc' | 'at'>) => {
    const line = { v: 1, pc: 'office', at: clock(), ...data };
    shared.append(`docs-office-${dealId}.jsonl`, JSON.stringify(line) + '\n');
  };
  const service = () => {
    const local = new Mem();
    return nodeDocuments({
      shared, local, sharedPath: root, workPath: root, installId: 'office', clock, linksNow,
      folders: async () => [folder], foldersNow: () => [folder],
      keeper: new StoreKeeper(new StandInService(), local, { clock }),
    });
  };
  for (const dealId of ['d1', 'd2']) {
    append(dealId, first);
    append(dealId, second);
    append(dealId, {
      ...second, docId: 'outside', hash: 'outside', name: 'Other.pdf', rel: 'Other.pdf', folder: '/Other',
    });
    settle(service(), dealId);
  }
  return { append, service };
}

function settle(docs: ReturnType<typeof nodeDocuments>, dealId: string, latest = first.docId) {
  const component = docs.familyView(dealId).components[0];
  docs.appendFamily(dealId, {
    kind: 'family', input: component.input, fingerprint: familyFingerprint(component, []),
    families: [cleanFamilyDecision([[first.docId], [second.docId]], latest)],
    comparisons: [], scores: [], checkedMeaning: [], comparisonCandidates: [],
    gone: component.evidence.filter(({ gone }) => gone).map(({ docId }) => docId),
  });
}

async function read(docs: ReturnType<typeof nodeDocuments>, dealId: string) {
  const families = val(await docs.families!(dealId));
  const drafts = val(await docs.drafts(dealId, first.docId));
  return { families, drafts };
}

function deepFreeze(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  for (const child of Object.values(value)) deepFreeze(child);
  Object.freeze(value);
}

it('shares one grouping per deal across both reads and rebuilds once per edit', async () => {
  const at = clock();
  const choice: LinkRead = {
    inConflict: false,
    link: {
      id: 'choice', dealId: 'd1', docId: first.docId, mode: 'linked', family: 'spa',
      current: true, createdAt: at, updatedAt: at, rev: 1,
    },
  };
  const other: LinkRead = {
    inConflict: false, link: { ...choice.link, id: 'other', docId: second.docId, current: false },
  };
  const conflict: LinkRead = {
    inConflict: true, link: { ...choice.link, id: 'conflict', docId: 'outside' },
  };
  const { append, service } = fixture((dealId) => dealId === 'd1' ? [choice, other, conflict] : []);
  const docs = service();
  const initial = await read(docs, 'd1');
  expect(initial.drafts.map(({ docId }) => docId)).toEqual([first.docId, second.docId]);
  expect(initial.families.problems).toEqual([{ docId: 'outside', reason: 'conflict' }]);
  deepFreeze(initial.families);
  const otherDeal = await read(docs, 'd2');
  expect(otherDeal.families.families[0].mode).toBe('auto');
  expect(build).toHaveBeenCalledTimes(2);
  expect(await read(docs, 'd1')).toEqual(initial);
  expect(await read(docs, 'd2')).toEqual(otherDeal);
  expect(build).toHaveBeenCalledTimes(2);

  const renamed = { ...second, name: 'Revised Agreement.pdf', rel: 'Revised Agreement.pdf' };
  const edits = [
    () => append('d1', { ...renamed, left: { folder, rel: second.rel } }),
    () => append('d1', { docId: second.docId, left: { folder, rel: renamed.rel } }),
    () => {
      choice.link.current = false;
      choice.link.rev++;
      other.link.current = true;
      other.link.rev++;
    },
  ];
  for (const edit of edits) {
    build.mockClear();
    edit();
    const actual = await read(docs, 'd1');
    expect(await read(docs, 'd2')).toEqual(otherDeal);
    expect(await read(docs, 'd1')).toEqual(actual);
    expect(build).toHaveBeenCalledTimes(1);
    expect(actual).toEqual(await read(service(), 'd1'));
  }
  const final = await read(docs, 'd1');
  expect(final.drafts[1]).toMatchObject({ doc: renamed.name, gone: true });
  expect(initial.drafts[0].current).toBe(true);
  expect(final.drafts[0].current).toBe(false);
  expect(initial.families.families[0].drafts[0].current).toBe(true);
  expect(final.families.families[0].drafts[0].current).toBe(false);
});

it('groups the retained records automatically with null links or no link reader', async () => {
  const docs = fixture().service();
  const withoutLinks = await read(docs, 'd1');
  expect(await read(docs, 'd2')).toEqual(withoutLinks);
  expect(await read(docs, 'd1')).toEqual(withoutLinks);
  expect(build).toHaveBeenCalledTimes(2);
  expect(await read(fixture(() => null).service(), 'd1')).toEqual(withoutLinks);
  expect(await read(fixture(() => []).service(), 'd1')).toEqual(withoutLinks);
  expect(withoutLinks.drafts.map(({ docId }) => docId)).toEqual([first.docId, second.docId]);
  expect(build).toHaveBeenCalledTimes(4);
  for (const [drafts] of build.mock.calls) {
    expect(drafts.map(({ docId }) => docId)).toEqual([first.docId, second.docId]);
  }
});

it('regroups when an attached document is renamed', () => {
  const grouping = searchMemo();
  const attached = (docId: string, name: string) =>
    ({ docId, folder: ATTACHED, name, rel: `${docId}.pdf` }) as DocRecord;
  const records = [attached('a1', 'Side Letter v1.pdf'), attached('a2', 'Side Letter v2.pdf')];
  records[0].relations = { same: ['a2'], reason: 'Revision' };
  const paths = (list: DocRecord[]) => grouping.groupedFamilies('d1', list, [], []).families
    .flatMap(({ drafts }) => drafts.map(({ path }) => path));
  const before = paths(records);
  expect(before).toHaveLength(2);
  const renamed = [records[0], { ...records[1], name: 'Side Letter v3.pdf' }];
  const after = paths(renamed);
  expect(after).not.toEqual(before);
  expect(after).toEqual(paths(renamed.map((record) => ({ ...record }))));
});

it('regroups when a gone document keeps its name but its recorded place changes', async () => {
  const { append, service } = fixture();
  const docs = service();
  append('d1', { docId: second.docId, left: { folder, rel: second.rel } });
  settle(docs, 'd1');
  const before = await read(docs, 'd1');
  expect(before.drafts[1]).toMatchObject({ docId: second.docId, gone: true });
  append('d1', { ...second, rel: 'Moved/SPA v2.pdf', left: { folder, rel: 'Moved/SPA v2.pdf' } });
  const after = await read(docs, 'd1');
  expect(after.drafts).toEqual([]);
  expect(after).toEqual(await read(service(), 'd1'));
});

it('refreshes the listed latest version when only a peer outcome changes', async () => {
  const { service } = fixture();
  const docs = service();
  const before = await read(docs, 'd1');
  expect(before.drafts.find(({ current }) => current)?.docId).toBe(first.docId);
  settle(service(), 'd1', second.docId);
  const after = await read(docs, 'd1');
  expect(after.drafts.find(({ current }) => current)?.docId).toBe(second.docId);
});

it('withholds a rationale when a non-family candidate is closed', () => {
  const firstRecord = {
    ...first,
    relations: { same: ['two'], candidates: ['two', 'closed'], reason: 'The closed file supports this link' },
  };
  const closedRecord = { ...second, docId: 'closed', stated: { date: { page: 1, quote: 'Restricted date' } } };
  const records = [firstRecord, second, closedRecord];
  const grouped = searchMemo().groupedFamilies('deal', records, []);
  const byId = new Map(records.map((record) => [record.docId, record]));
  const reason = { kind: 'Draft relation', text: firstRecord.relations.reason };
  const listing = (closed: ReadonlyMap<string, string>) =>
    familyListing(grouped.families, byId, { closed, room: 'Attachments', placeOf: () => undefined });
  const closed = new Map([['closed', 'Restricted']]);
  expect(listing(closed)[0].drafts[0].clues).not.toContainEqual(reason);
  expect(listing(new Map([['elsewhere', 'Other folder']]))[0].drafts[0].clues).toContainEqual(reason);
  expect(listing(new Map([['two', 'Restricted']]))[0].drafts[0].clues).not.toContainEqual(reason);
  expect(listing(new Map())[0].drafts[0].clues).toContainEqual(reason);
});

it('omits a closed draft’s stated date', () => {
  const firstRecord = { ...first, stated: { date: { page: 1, quote: 'Restricted date' } } };
  const records = [firstRecord, second];
  const grouped = searchMemo().groupedFamilies('deal', records, []);
  const byId = new Map(records.map((record) => [record.docId, record]));
  const closed = new Map([['one', 'Restricted']]);
  expect(familyDraftRefs(grouped.families[0], byId, { closed, room: 'Attachments' })[0].date).toBeNull();
});
