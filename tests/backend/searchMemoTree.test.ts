// @vitest-environment node
import { expectOk } from '../expectOk';
import { afterEach, expect, it, vi } from 'vitest';
import { treeKit } from '../../src/backend/agentTreeKit';
import { Combined, type Line } from '../../src/backend/changeLog';
import type { DocRecord } from '../../src/backend/documents';
import type { LinkRead } from '../../src/backend/familyLinks';
import { automaticFamilies } from '../../src/backend/families';
import { LogRepository } from '../../src/backend/logRepository';
import { roomPath } from '../../src/backend/roomPath';
import { cleanRecordsMemo, familyLinksReader, searchMemo, withCleanRecords } from '../../src/backend/searchMemo';
import { FamilyLink } from '../../src/domain/familyLink';
import type { Loaded } from '../../src/ports';
import { Mem } from '../adapters/memRepo';
import { isFirstTurn } from './aiKit';
import { clock, pc, tmp } from './docsKit';
import { deal, doc as reviewDoc, setup, val } from './reviewKit';

vi.mock('../../src/backend/families', { spy: true });
afterEach(() => vi.restoreAllMocks());

const dealId = 'd_00000000000000000000000000';
const at = '2026-01-01T00:00:00Z';

function doc(docId: string, name: string): DocRecord {
  return { docId, name, rel: name, folder: '/Room', size: 1, hash: 'hash' };
}

function link(): LinkRead {
  return {
    link: {
      id: 'link', docId: 'one', dealId, mode: 'auto', family: null, current: true,
      createdAt: at, updatedAt: at, rev: 1,
    },
    inConflict: false,
  };
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function room() {
  const first = doc('one', 'SPA v1.pdf');
  first.relations = { same: ['two'], reason: 'Revision' };
  return {
    dealId, records: [first, doc('two', 'SPA v2.pdf')],
    gone: [] as DocRecord[], links: [link()], shut: new Map<string, string>(),
    clean: new Map<string, string | false>(), where: roomPath, rank: (_not: Set<string>): DocRecord[] => [],
  };
}

it('lists a link filed after the ids were first read, in filing order', () => {
  const combined = new Combined();
  combined.add(linkFiling(1, 'first', 2));
  expect(combined.familyLinkIds(dealId)).toEqual(['first']);
  combined.add(linkFiling(2, 'later', 5));
  expect(combined.familyLinkIds(dealId)).toEqual(['first', 'later']);
  combined.add(linkFiling(3, 'sooner', 1));
  expect(combined.familyLinkIds(dealId)).toEqual(['sooner', 'first', 'later']);
});

it('groups a tree of only the sighted documents without disturbing search or itself', () => {
  const input = room();
  const search = searchMemo();
  const snapshot = search.fullSnapshot(dealId, input.records);
  const live = search.groupedFamilies(dealId, input.records, input.links, [], snapshot);
  const sighted = input.records.slice(0, 1);
  const tree = search.groupedFamilies(dealId, sighted, input.links);
  expect(search.groupedFamilies(dealId, sighted.slice(), input.links)).toBe(tree);
  expect(search.fullSnapshot(dealId, input.records)).toBe(snapshot);
  expect(search.groupedFamilies(dealId, input.records, input.links, [], snapshot)).toBe(live);
  expect(tree).not.toBe(live);
});

it('keeps the live-only grouping when a tree with gone drafts is built in between', () => {
  const input = room();
  const search = searchMemo();
  const snapshot = search.fullSnapshot(dealId, input.records);
  const live = search.groupedFamilies(dealId, input.records, input.links, [], snapshot);
  const gone = [doc('old', 'SPA v0.pdf')];
  expect(search.groupedFamilies(dealId, input.records, input.links, gone)).not.toBe(live);
  expect(search.groupedFamilies(dealId, input.records, input.links, [], snapshot)).toBe(live);
});

it('shares frozen live grouping with the tree and filters closed folders on each build', () => {
  const input = room();
  const search = searchMemo();
  const grouped = search.groupedFamilies(dealId, input.records, input.links);
  deepFreeze(grouped);
  const build = vi.mocked(automaticFamilies);
  build.mockClear();
  expect(treeKit(input, search).docs).toHaveLength(2);
  expect(build).not.toHaveBeenCalled();
  input.shut.set('one', 'Room');
  input.clean.set('two', 'one');
  input.rank = (not: Set<string>) => input.records.filter(({ docId }) => !not.has(docId));
  const closed = treeKit(input, search);
  expect(build).not.toHaveBeenCalled();
  expect(closed.docs).toEqual([]);
  expect(closed.find('spa')).toEqual([]);
  expect(closed.closed('spa')).toEqual(['Room']);
  expect([...closed.clueRecords]).toEqual([...treeKit(input).clueRecords]);
  expect(search.groupedFamilies('other', input.records, input.links)).not.toBe(grouped);
});

it('matches a fresh tree across live edits, moving to gone, and edits to gone paths', () => {
  const input = room();
  const search = searchMemo();
  const edits = [
    () => { input.records[0].rel = 'Other.pdf'; },
    () => { input.records.push(doc('three', 'SPA v3.pdf')); },
    () => { input.gone.push(input.records.splice(1, 1)[0]); },
    () => { input.gone[0].rel = 'Other v2.pdf'; },
    () => { input.gone[0].docId = 'changed-gone-id'; },
    () => { input.gone.push(doc('gone', 'SPA v4.pdf')); },
    () => { input.records.pop(); },
  ];
  treeKit(input, search);
  for (const edit of edits) {
    const before = search.groupedFamilies(dealId, input.records, input.links, input.gone);
    edit();
    expect(search.groupedFamilies(dealId, input.records, input.links, input.gone)).not.toBe(before);
    const tree = treeKit(input, search);
    const fresh = treeKit(input);
    expect(tree.docs).toEqual(fresh.docs);
    expect([...tree.clueRecords]).toEqual([...fresh.clueRecords]);
    for (const record of input.gone) expect(tree.clueRecords.get(record.docId)).toBe(record);
  }
  expect(search.groupedFamilies(dealId, input.records, input.links, input.gone.map((record) => ({ ...record }))))
    .toBe(search.groupedFamilies(dealId, input.records, input.links, input.gone));
});

const linkEdits: [string, (read: LinkRead) => void][] = [
  ['id', (read) => { read.link.id = 'other'; }],
  ['rev', (read) => { read.link.rev++; }],
  ['docId', (read) => { read.link.docId = 'two'; }],
  ['mode', (read) => { read.link.mode = 'alone'; }],
  ['family', (read) => { read.link.family = 'agreement'; }],
  ['current', (read) => { read.link.current = false; }],
  ['conflict', (read) => { read.inConflict = true; }],
];

it.each(linkEdits)('rebuilds after a link %s edit even if the caller mutates in place', (_, edit) => {
  const input = room();
  const search = searchMemo();
  const before = search.groupedFamilies(dealId, input.records, input.links);
  edit(input.links[0]);
  expect(search.groupedFamilies(dealId, input.records, input.links)).not.toBe(before);
  expect(treeKit(input, search).docs).toEqual(treeKit(input).docs);
});

function linkRow(): Loaded {
  const { link: data } = link();
  return {
    id: data.id, kind: 'familyLink', rev: 1,
    envelope: { schema: 1, kind: 'familyLink', rev: 1, updatedAt: at, data },
  };
}

it('parses only changed rows, including invalid rows, and retains unchanged reads and arrays', () => {
  const first = linkRow();
  const second = { ...linkRow(), id: 'second' };
  const rows = [first, second];
  const parse = vi.spyOn(FamilyLink, 'safeParse');
  let readable = true;
  const read = familyLinksReader(() => readable ? [...rows] : null);
  const before = read(dealId)!;
  expect(before).toHaveLength(2);
  expect(read(dealId)).toBe(before);
  expect(parse).toHaveBeenCalledTimes(2);
  readable = false;
  expect(read(dealId)).toBeNull();
  readable = true;
  expect(read(dealId)).toBe(before);
  first.rev++;
  expect(read(dealId)![0].link.rev).toBe(2);
  expect(read(dealId)![1]).toBe(before[1]);
  first.conflict = [];
  expect(read(dealId)![0].inConflict).toBe(true);
  first.envelope.data = {};
  expect(read(dealId)).toEqual([before[1]]);
  expect(read(dealId)).toEqual([before[1]]);
  expect(parse).toHaveBeenCalledTimes(5);
  first.envelope.data = before[0].link;
  expect(read(dealId)).toHaveLength(2);
  expect(read('other')).not.toBe(read(dealId));
  rows.reverse();
  expect(read(dealId)?.[0]).toBe(before[1]);
  rows.pop();
  expect(read(dealId)).toEqual([before[1]]);
});

it('reuses the clean-record map and sees both in-place edits and replacement records', () => {
  const records = [doc('clean', 'SPA.pdf')];
  const pair = new Map<string, string | false>([['redline', 'clean'], ['unknown', false]]);
  const read = cleanRecordsMemo(pair);
  const before = read(records);
  expect([...before]).toEqual([['redline', records[0]]]);
  records[0].summary = 'Edited';
  expect(read([...records])).toBe(before);
  expect(before.get('redline')?.summary).toBe('Edited');
  const replacement = { ...records[0], summary: 'Replacement' };
  expect(read([replacement]).get('redline')).toBe(replacement);
});

it('does not scan unrelated record states when peeking family links', async () => {
  const repo = new LogRepository({ shared: new Mem(), local: new Mem(), user: () => 'user', label: 'PC' });
  const writes = [
    { kind: 'question' as const, id: 'question', data: { id: 'question' }, expectedRev: null },
    { kind: 'familyLink' as const, id: 'link', data: link().link, expectedRev: null },
  ];
  const add = writes.map(({ kind, id }) => ({ kind, id }));
  expectOk(await repo.transaction({ writes, index: { dealId, add } }));
  const resolve = vi.spyOn(Combined.prototype, 'state');
  expect(repo.peekAll('familyLink', dealId)?.map(({ id }) => id)).toEqual(['link']);
  expect(resolve.mock.calls.some(([kind]) => kind === 'question')).toBe(false);
});

it('inserts a missing clean record once and preserves the positions of existing records', () => {
  const clean = doc('clean', 'SPA.pdf');
  const first = doc('first', 'SPA first blackline.pdf');
  const second = doc('second', 'SPA second blackline.pdf');
  const cleans = new Map([[first.docId, clean], [second.docId, clean]]);
  expect(withCleanRecords([first, second, first], cleans)).toEqual([clean, first, second, first]);
  expect(withCleanRecords([first, clean, second], cleans)).toEqual([first, clean, second]);
});

function linkFiling(seq: number, id: string, first: number): Line {
  const pc = 'pc';
  return {
    v: 1, pc, seq, at: `2026-01-01T00:00:0${first}Z`, by: 'user', from: 'PC',
    recs: [{ kind: 'familyLink', id, ver: `${pc}.${seq}.0`, base: [], data: { ...link().link, id } }],
    index: { dealId, add: [{ kind: 'familyLink', id }] },
  };
}

it('updates indexed link order for earlier filings and excludes deleted and purged links', () => {
  const combined = new Combined();
  const first = linkFiling(1, 'first', 2);
  const second = linkFiling(2, 'second', 3);
  combined.add(first);
  combined.add(second);
  expect(combined.familyLinkIds(dealId)).toEqual(['first', 'second']);
  const earlier = linkFiling(3, 'second', 1);
  combined.add({ ...earlier, recs: [] });
  expect(combined.familyLinkIds(dealId)).toEqual(['second', 'first']);
  combined.add({
    ...first, seq: 4, index: undefined,
    recs: [{ kind: 'familyLink', id: 'first', ver: 'pc.4.0', base: ['pc.1.0'], del: true }],
  });
  expect(combined.familyLinkIds(dealId)).toEqual(['second']);
  combined.add({ ...first, seq: 5, index: undefined, recs: [], purge: dealId });
  expect(combined.familyLinkIds(dealId)).toEqual([]);
});

it('builds the nodeAi tree from sighted drafts and reuses that grouping on a second build', async () => {
  const visible = reviewDoc(1, 'SPA v1.pdf', {
    summary: 'First draft', relations: { same: [], reason: 'No earlier draft' },
  });
  // Keep relation evidence settled so the report sweep does not change the grouping inputs between builds.
  const hidden = reviewDoc(2, 'SPA v2.pdf', {
    summary: 'Second draft', relations: { same: [visible.docId], reason: 'Revision' },
  });
  const shared = new Mem();
  for (const [pcId, record] of [['office', visible], ['peer', hidden]] as const) {
    const line = { ...record, v: 1, at: clock(), pc: pcId };
    shared.write(`docs-${pcId}-d1.jsonl`, JSON.stringify(line) + '\n');
  }
  const root = tmp();
  const make = () => setup(() => ({}), {}, {
    docs: pc(root, 'office', undefined, { shared }).docs,
    checklist: () => ({ broad: [{ id: 'b1', text: 'Review the SPA.' }], product: [], sector: [] }),
    agent: (call) => isFirstTurn(call)
      ? { tool: 'open_folder', folder: 'vdr' }
      : { items: [{ id: 'b1', result: 'gap', need: 'SPA guarantee' }] },
  });
  const listing = async (fixture: ReturnType<typeof make>) => {
    val(await fixture.ai.checkAll({ dealId: 'd1', deep: true }));
    await fixture.ai.settled();
    const { prompt } = fixture.agentCalls.at(-1)!;
    return prompt.split('\n').filter((line) => !/^(?:BEGIN|END) DOCUMENT TEXT /.test(line));
  };
  const cached = make();
  const fresh = make();
  await deal(cached.repo);
  await deal(fresh.repo);
  const build = vi.mocked(automaticFamilies);
  build.mockClear();
  const first = await listing(cached);
  expect(first.join('\n')).toContain('vdr/SPA v1.pdf — First draft');
  expect(first.join('\n')).not.toContain(hidden.name);
  const groupedIds = () => build.mock.calls.map(([drafts]) => drafts.map(({ docId }) => docId));
  // The first check groups sighted drafts for the tree, then all records for the report sweep.
  expect(groupedIds()).toEqual([[visible.docId], [visible.docId, hidden.docId]]);
  build.mockClear();
  expect(await listing(cached)).toEqual(first);
  expect(groupedIds()).toEqual([[visible.docId, hidden.docId]]);
  expect(await listing(fresh)).toEqual(first);
});

it.each([false, true])('invalidates both grouping slots for in-place relation and date edits (gone: %s)', (gone) => {
  const input = room();
  const search = searchMemo();
  const record = input.records[0];
  record.relations = { same: ['two'], reason: 'Earlier text' };
  record.stated = { date: { page: 1, quote: 'January 2026' } };
  record.times = { office: { modified: 1 } };
  if (gone) input.gone.push(input.records.shift()!);
  const tree = () => search.groupedFamilies(dealId, input.records, input.links, input.gone);
  const live = () => {
    const snapshot = search.fullSnapshot(dealId, input.records);
    return search.groupedFamilies(dealId, input.records, input.links, input.gone, snapshot);
  };
  const edits = [
    () => { record.relations!.reason = 'Later text'; },
    () => { record.stated!.date!.quote = 'February 2026'; },
    () => { record.times!.office.modified = 2; },
    () => { record.relations!.comparison = { revised: 'two', original: null }; },
    () => { record.relations!.comparison!.original = 'another'; },
    () => { record.relations!.same.splice(0); },
  ];
  for (const edit of edits) {
    const beforeTree = tree();
    const beforeLive = live();
    edit();
    expect.soft(tree()).not.toBe(beforeTree);
    expect.soft(live()).not.toBe(beforeLive);
  }
});
