// @vitest-environment node
import { markedAgainst, revisions, storedOutcome } from './comparisonFixture';
import { withEvidenceDocs } from './evidenceDocsKit';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { treeKit } from '../../src/backend/agentTreeKit';
import type { nodeAi } from '../../src/backend/ai';
import { composeBackend } from '../../src/backend/compose';
import * as blacklines from '../../src/backend/blacklines';
import { sha256 } from '../../src/domain/sha256';
import { docsUnusable } from '../../src/backend/recordIds';
import type { LinkRead } from '../../src/backend/familyLinks';
import { reportCandidates } from '../../src/backend/reportsKit';
import { sweep, type ReportLine } from '../../src/backend/reports';
import { ATTACHED, roomPath } from '../../src/backend/roomPath';
import { StandInService } from '../../src/backend/service';
import { familyLinkId } from '../../src/domain/familyLink';
import { ask, isFirstTurn, searchFor, searching, setup as chat } from './aiKit';
import { clock, FA, keepLines, put, tmp } from './docsKit';
import { kit } from './reportsFixtures';
import { deal, doc, sentNames, setup, val } from './reviewKit';

const DEAL = 'd_00000000000000000000000000';
const at = '2026-01-01T00:00:00.000Z';
const baseRoom = () => [
  ...Array.from({ length: 120 }, (_, index) => [1, 2].map((draft) => {
    const name = `Collateral Schedule ${index} v${draft}.pdf`;
    return doc(100 + index * 2 + draft, name, { rel: `Collateral/Facility ${index}/${name}` });
  })).flat(),
  ...Array.from({ length: 1_760 }, (_, index) => doc(1_000 + index, `Property schedule for tract ${index}.pdf`)),
];
const shown = (number: number, folder: string, name: string) => doc(number, name, { rel: `${folder}/${name}` });
const first = shown(1, 'Finance', 'Facility Agreement.pdf');
const current = shown(2, 'Finance', 'Renegotiated Loan.pdf');
const comparison = {
  ...shown(3, 'Finance', 'Facility Agreement blackline.pdf'), ...markedAgainst(current, first),
};
const linked = (docId: string, family: string, current: boolean, rev = 1): LinkRead => ({
  inConflict: false,
  link: { id: familyLinkId(DEAL, docId), dealId: DEAL, docId, family, current,
    mode: 'linked', rev, createdAt: at, updatedAt: at },
});
const backgroundLinks = () => baseRoom().slice(0, 150).map(({ docId }) => {
  const read = linked(docId, '', false);
  return { ...read, link: { ...read.link, mode: 'auto' as const, family: null } };
});
const withChoice = (chosen = current.docId, rev = 1) => [
  ...backgroundLinks(),
  ...[first.docId, current.docId].map((id) => linked(id, first.docId, id === chosen, rev)),
];

const chosenCurrentTest = 'lists a linked family in the check agent listing'
  + ' with the chosen current marked as the person’s choice';

it(chosenCurrentTest, async () => {
  const fixture = setup(() => ({}), { d1: [first, current, ...baseRoom()] }, {
    linksNow: () => withChoice(),
    checklist: () => ({ broad: [{ id: 'b1', text: 'Review the facility.' }], product: [], sector: [] }),
    agent: (call) => isFirstTurn(call)
      ? { tool: 'open_folder', folder: 'vdr/Finance' }
      : { items: [{ id: 'b1', result: 'gap', need: 'Facility guarantee' }] },
  });
  await deal(fixture.repo);
  val(await fixture.ai.checkAll({ dealId: 'd1', deep: true }));
  const listing = fixture.agentCalls[1].prompt;
  expect(listing).toContain('Renegotiated Loan.pdf');
  expect(listing).toContain('(current chosen)');
  expect(listing).not.toContain('the newest is');
});

it('keeps a family’s drafts together in the read order without ranking them', async () => {
  const name = 'EPC contract.pdf';
  const old = shown(4, 'Drafts/2026-02-01', name);
  const revised = shown(5, 'Drafts/2026-03-01', name);
  const newest = shown(6, 'Drafts/2026-04-01', name);
  Object.assign(old, { decision: revisions(old.docId, revised.docId, newest.docId) });
  const guarantee = shown(7, 'Other', 'EPC guarantee.pdf');
  const fixture = searching(() => ({ text: 'OK', sources: [] }), 'EPC contract guarantee',
    { d1: [newest, revised, guarantee, old, ...baseRoom()] }, { width: 4, linksNow: backgroundLinks });
  val(await fixture.ai.answer(ask('What does the EPC contract and guarantee say?')));
  expect(fixture.calls[0].prompt.indexOf(old.rel)).toBeLessThan(fixture.calls[0].prompt.indexOf(newest.rel));
  expect(fixture.calls[0].prompt.indexOf(revised.rel)).toBeLessThan(fixture.calls[0].prompt.indexOf(newest.rel));
});

it('reads every draft of a report family and passes the other drafts’ earlier results', async () => {
  const name = 'Independent Engineer Report.pdf';
  const drafts = [1, 2, 3].map((month) => shown(9 + month, `Reports/2026-0${month}-01`, name));
  const decision = revisions(...drafts.map(({ docId }) => docId));
  const all = [...drafts, ...baseRoom()];
  const candidates = reportCandidates(all, { where: roomPath, shut: new Map(), blacklines: new Map() },
    [], [decision]);
  expect(candidates.docs.map(({ docId }) => docId)).toEqual(all.map(({ docId }) => docId));
  const [first, second, last] = drafts;
  const log: ReportLine[] = [
    { sorted: { docs: all.map(({ docId }) => docId), reports: drafts.map(({ docId }) => docId), unsure: [] } },
    { read: { doc: first.docId, advisor: 'Independent engineer', issues: [{ title: 'Inverter warranty' }] } },
    { read: { doc: second.docId, advisor: 'Independent engineer', issues: [{ title: 'Substation timetable' }] } },
  ];
  const fixture = kit(candidates.docs, {
    log, earlier: candidates.earlier,
    answer: ({ kind }) => kind === 'report' ? { advisor: 'Independent engineer', issues: [] } : undefined,
  });
  await sweep(fixture.k);
  const reportRead = fixture.calls.find((call) => call.kind === 'report')!;
  expect(reportRead.prompt).toContain(last.docId);
  expect(reportRead.prompt).toContain('Inverter warranty');
  expect(reportRead.prompt).toContain('Substation timetable');
});

it('keeps the blackline chain when a family is linked', () => {
  const line = shown(16, 'Finance', 'Facility Agreement Redline to Renegotiated Loan.pdf');
  Object.assign(line, markedAgainst(first, current));
  const docs = [first, current, line, ...baseRoom()];
  const links = withChoice(first.docId);
  const outcomes = [storedOutcome(docs)];
  const pairs = blacklines.cleanDrafts([], outcomes);
  expect(blacklines.againstOf(docs, pairs, links, new Set(), [], outcomes).get(line.docId)).toBe('own');
  const separated = linked(current.docId, '', false);
  const alone: LinkRead = { ...separated, link: { ...separated.link, mode: 'alone', family: null } };
  const remaining = links.filter(({ link }) => link.docId !== current.docId);
  const against = blacklines.againstOf(docs, pairs, [...remaining, alone], new Set(), [], outcomes);
  expect(against.get(line.docId)).toBe('unknown');
  expect(pairs.get(line.docId)).toBe(first.docId);
});

function comparisonDocs() {
  const records = [first, current, comparison, ...baseRoom()];
  const docs = withEvidenceDocs({
    records: () => records, attachedRoom: () => 'Attachments',
    wanted: async (_dealId, ids) => records.filter(({ docId }) => ids.includes(docId)).map(({ docId, name }) => ({
      docId, name, read: () => new TextEncoder().encode(name),
    })),
  });
  const view = docs.familyView('d1');
  return { ...docs, familyView: () => view };
}

async function askAboutComparison(linksNow: () => LinkRead[] | null) {
  const fixture = chat(() => ({ text: 'OK', sources: [] }), {}, {
    linksNow,
    docs: comparisonDocs(),
    turn: () => ({ text: 'OK', sources: [] }),
  });
  const run = async () => {
    val(await fixture.ai.answer(ask('Read the blackline', {
      attachments: [{ doc: comparison.name, docId: comparison.docId }],
    })));
  };
  return { ...fixture, run };
}

it('recomputes blacklines once after a link changes, at 2,000 documents and 150 links', async () => {
  let links = withChoice();
  const fixture = await askAboutComparison(() => links);
  const pair = vi.spyOn(blacklines, 'comparisonReads');
  try {
    await fixture.run();
    await fixture.run();
    expect(sentNames(fixture.turns.at(-1)!)).toContain(current.name);
    const before = pair.mock.calls.length;
    links = withChoice(first.docId, 2);
    await fixture.run();
    await fixture.run();
    expect(pair.mock.calls.length - before).toBe(1);
    expect(sentNames(fixture.turns.at(-1)!)).toContain(first.name);
    expect(sentNames(fixture.turns.at(-1)!)).not.toContain(current.name);
  } finally {
    pair.mockRestore();
  }
});

it('does not cache blacklines computed from an unreadable deal', async () => {
  let links: LinkRead[] | null = null;
  const fixture = await askAboutComparison(() => links);
  await fixture.run();
  links = withChoice();
  await fixture.run();
  expect(fixture.turns[0].prompt).toContain('may or may not be an earlier draft');
  expect(fixture.turns.at(-1)!.prompt).toContain('a comparison of two drafts');
});

function backendOn(root: string, label: string) {
  return composeBackend({
    sharedPath: path.join(root, 'shared'), localPath: path.join(root, label), workPath: path.join(root, 'work', label),
    label, user: () => 'Tester', service: new StandInService(),
  });
}

async function indexedDeal(drafts = [first, current]) {
  const root = tmp();
  const backend = backendOn(root, 'Office');
  const room = path.join(root, 'vdr');
  const dealWrite = {
    kind: 'deal' as const, id: DEAL, data: { id: DEAL, folders: [{ path: room }] }, expectedRev: null,
  };
  val(await backend.repo.transaction({ writes: [dealWrite], index: { dealId: '_', add: [dealWrite] } }));
  const lines = [...drafts, ...baseRoom()].map((record) => ({
    v: 1, at: clock(), pc: 'office', ...record, folder: record.folder === ATTACHED ? ATTACHED : room,
  }));
  keepLines(root, lines, DEAL);
  return { root, backend, room };
}

async function writeLinks(backend: ReturnType<typeof backendOn>) {
  const writes = withChoice().map(({ link }) => ({
    kind: 'familyLink' as const, id: link.id, data: link, expectedRev: null,
  }));
  const add = writes.map(({ kind, id }) => ({ kind, id }));
  val(await backend.repo.transaction({ writes, index: { dealId: DEAL, add } }));
}

it('reads a link written a moment ago', async () => {
  const { backend } = await indexedDeal();
  try {
    expect(val(await backend.docs.drafts(DEAL, first.docId))).toEqual([]);
    await writeLinks(backend);
    const drafts = val(await backend.docs.drafts(DEAL, first.docId));
    expect(drafts.map(({ docId }) => docId)).toEqual([first.docId, current.docId]);
  } finally {
    await backend.close();
  }
});

it("reads another PC's link after sync", async () => {
  const { root, backend } = await indexedDeal();
  const peer = backendOn(root, 'Home');
  try {
    expect(val(await peer.docs.drafts(DEAL, first.docId))).toEqual([]);
    await writeLinks(backend);
    await peer.repo.sync?.();
    const drafts = val(await peer.docs.drafts(DEAL, current.docId));
    expect(drafts.map(({ docId }) => docId)).toEqual([first.docId, current.docId]);
  } finally {
    await Promise.all([peer.close(), backend.close()]);
  }
});

it('does not offer substitute drafts for a comparison with unresolved sides', async () => {
  const closed = shown(17, 'Restricted', 'Confidential Signed Facility.pdf');
  const line = shown(18, 'Legal', comparison.name);
  Object.assign(line, markedAgainst());
  const records = [first, current, closed, line, ...baseRoom()];
  const links = [...backgroundLinks(), ...[first, current, closed]
    .map(({ docId }) => linked(docId, first.docId, false))];
  const fixture = chat(() => ({ text: 'OK', sources: [] }), { d1: records }, {
    linksNow: () => links,
    docs: withEvidenceDocs({
      records: () => records,
      attachedRoom: () => 'Attachments',
      wanted: async (_dealId, ids) => records.filter(({ docId }) => ids.includes(docId)).map(({ docId, name }) => ({
        docId, name, read: () => new TextEncoder().encode(name),
      })),
      shut: () => new Map([[closed.docId, 'vdr/Restricted']]),
    }),
    turn: () => ({ text: 'OK', sources: [] }),
  });
  val(await fixture.ai.answer(ask('Read the blackline', { attachments: [{ doc: line.name, docId: line.docId }] })));
  const prompt = fixture.turns[0].prompt;
  expect(prompt).toContain("no clean draft is available here");
  expect(prompt).not.toContain(closed.name);
  expect(prompt).not.toContain(closed.docId);
});

it('keeps the comparison’s identified revised side when an earlier draft is chosen current', () => {
  const previous = shown(19, 'Legal', 'Facility Agreement v1.pdf');
  const selected = shown(20, 'Legal', 'Facility Agreement v2.pdf');
  const line = shown(21, 'Legal', 'Facility Agreement v1 vs Facility Agreement v2.pdf');
  Object.assign(line, markedAgainst(selected, previous));
  const links = [...backgroundLinks(), linked(previous.docId, previous.docId, true),
    linked(selected.docId, previous.docId, false)];
  const records = [previous, selected, line, ...baseRoom()];
  const outcomes = [storedOutcome(records)];
  const pairs = blacklines.cleanDrafts([], outcomes);
  expect(pairs.get(line.docId)).toBe(selected.docId);
  expect(blacklines.againstOf(records, pairs, links, new Set(), [], outcomes).get(line.docId)).toBe('own');
});

it('keeps the link review state when the other selected draft is in a closed folder', () => {
  const closed = shown(22, 'Restricted', 'Restricted Facility Terms.pdf');
  const options = {
    dealId: DEAL,
    records: [first, current, closed, ...baseRoom()],
    clean: new Map(),
    shut: new Map([[closed.docId, 'vdr/Restricted']]),
    rank: () => [],
    where: roomPath,
    links: [
      ...withChoice(),
      linked(closed.docId, first.docId, true),
    ],
  };
  const tree = treeKit(options);
  expect(tree.docs.find(({ docId }) => docId === current.docId)).toMatchObject({ review: true });
  expect(tree.docs.find(({ docId }) => docId === closed.docId)).toBeUndefined();
});

it('marks an older-only finding when the chosen current is read first', async () => {
  const fresh = shown(25, 'Reports/2026-03-01', 'Independent Engineer Report.pdf');
  const previous = shown(26, 'Reports/2026-01-01', 'Independent Engineer Report.pdf');
  const reports = [fresh, previous];
  const docs = [...reports, ...baseRoom()];
  const ids = docs.map(({ docId }) => docId);
  const log: ReportLine[] = [{ sorted: { docs: ids, reports: reports.map(({ docId }) => docId), unsure: [] } }];
  const fixture = kit(docs, {
    log,
    earlier: new Map([[fresh.docId, [previous.docId]], [previous.docId, [fresh.docId]]]),
    answer: ({ kind, prompt }) => {
      if (kind !== 'report') return undefined;
      if (prompt.includes(`Documents:\n${fresh.docId}:`)) return { issues: [], current: fresh.docId };
      return { issues: [{
        title: 'Substation timetable',
        body: ['The substation delivery falls after energization. [^1]'],
        sources: [{ doc: previous.docId, page: 1, quote: 'after energization' }],
        pastOnly: true,
      }], current: fresh.docId };
    },
  });
  fixture.k.family = () => ({
    text: 'Draft family: Independent Engineer Report.pdf', selected: fresh.docId, handles: reports.map((x) => x.docId),
  });
  fixture.k.unusable = (sent, keys, shown, listed) => docsUnusable(sent, false, keys, () => '', shown, [], listed);
  await sweep(fixture.k);
  expect(fixture.calls.filter((call) => call.kind === 'report')).toHaveLength(2);
  // naming the current draft, which is shown only in the family clues, is not an id the model was not given
  const namesCurrent = JSON.stringify({ issues: [], current: fresh.docId });
  expect(await fixture.calls[1].unusable!(namesCurrent)).toBe(false);
  expect(fixture.calls[1].prompt).toContain('Draft family: Independent Engineer Report.pdf');
  // the current draft's read raised nothing: that is told, so "pastOnly" can be judged against it
  const none = `BEGIN DOCUMENT TEXT ${fresh.docId}\nno issues\nEND DOCUMENT TEXT ${fresh.docId}`;
  expect(fixture.calls[1].prompt).toContain(none);
  const finding = [...fixture.findings.values()].find(({ title }) => title === 'Substation timetable')!;
  expect(fixture.marks).toEqual([{
    id: finding.id, why: 'No longer raised in Independent Engineer Report.pdf',
  }]);
});

it('marks an older-only finding the older report raised in an earlier try, when it is covered on retry', async () => {
  const fresh = shown(25, 'Reports/2026-03-01', 'Independent Engineer Report.pdf');
  const previous = shown(26, 'Reports/2026-01-01', 'Independent Engineer Report.pdf');
  const reports = [fresh, previous];
  const docs = [...reports, ...baseRoom()];
  const ids = docs.map(({ docId }) => docId);
  const log: ReportLine[] = [
    { sorted: { docs: ids, reports: reports.map(({ docId }) => docId), unsure: [] } },
    { read: { doc: fresh.docId, advisor: 'Independent engineer', issues: [], current: fresh.docId } },
  ];
  const findings = new Map([['f1', { id: 'f1', title: 'Substation timetable', report: previous.docId }]]);
  const fixture = kit(docs, {
    log,
    findings,
    earlier: new Map([[fresh.docId, [previous.docId]], [previous.docId, [fresh.docId]]]),
    answer: ({ kind }) => (kind === 'report' ? {
      issues: [{ covered: 'f1', sources: [{ doc: previous.docId, page: 1, quote: 'after energization' }],
        pastOnly: true }],
      current: fresh.docId,
    } : undefined),
  });
  fixture.k.family = () => ({
    text: 'Draft family: Independent Engineer Report.pdf', selected: fresh.docId,
    handles: [fresh.docId, previous.docId],
  });
  await sweep(fixture.k);
  expect(fixture.marks).toEqual([{ id: 'f1', why: 'No longer raised in Independent Engineer Report.pdf' }]);
});

it('tells each draft only the issues it raised itself, not those carried from others', async () => {
  const name = 'Independent Engineer Report.pdf';
  const v1 = shown(27, 'Reports/2026-01-01', name);
  const v2 = shown(28, 'Reports/2026-02-01', name);
  const v3 = shown(29, 'Reports/2026-03-01', name);
  const docs = [v1, v2, v3, ...baseRoom()];
  const ids = docs.map(({ docId }) => docId);
  const log: ReportLine[] = [
    { sorted: { docs: ids, reports: [v1.docId, v2.docId, v3.docId], unsure: [] } },
    { read: { doc: v1.docId, advisor: 'Independent engineer', issues: [{ title: 'Substation timetable' }] } },
  ];
  const fixture = kit(docs, {
    log,
    earlier: new Map([
      [v1.docId, [v2.docId, v3.docId]], [v2.docId, [v1.docId, v3.docId]], [v3.docId, [v1.docId, v2.docId]],
    ]),
    answer: ({ kind }) => (kind === 'report' ? { issues: [], current: v3.docId } : undefined),
  });
  fixture.k.family = () => ({
    text: `Draft family: ${name}`, selected: v3.docId, handles: [v1.docId, v2.docId, v3.docId],
  });
  await sweep(fixture.k);
  const thirdPrompt = fixture.calls.filter((call) => call.kind === 'report')
    .map(({ prompt }) => prompt).find((prompt) => prompt.includes(`Documents:\n${v3.docId}:`))!;
  expect(thirdPrompt).toContain(`BEGIN DOCUMENT TEXT ${v2.docId}\nno issues\nEND DOCUMENT TEXT ${v2.docId}`);
  expect(thirdPrompt).toContain(`BEGIN DOCUMENT TEXT ${v1.docId}\nE1\nEND DOCUMENT TEXT ${v1.docId}`);
});

const closedDraftTest = 'keeps membership and the current choice behind a closed folder (copy: $copy)';
it.each([{ copy: false }, { copy: true }])(closedDraftTest,
  async ({ copy }) => {
    const open = { ...first, summary: 'Initial agreement', stated: { version: { page: 1, quote: 'First draft' } } };
    const closed = {
      ...current, rel: `Restricted/${current.name}`, summary: 'Revised agreement',
      hash: sha256(FA), size: FA.length,
      stated: { version: { page: 2, quote: 'Confidential execution draft' } },
      properties: { Title: 'Confidential financing terms' },
      created: Date.parse(at),
    };
    const attachment = { ...closed, folder: ATTACHED, rel: `${DEAL}/office/${current.docId}.pdf` };
    const { backend, root, room } = await indexedDeal(copy ? [open, closed, attachment] : [open, closed]);
    if (copy) put(path.join(root, 'shared', 'attachments'), attachment.rel, FA);
    const read = fs.readdirSync;
    const restricted = path.join(room, 'Restricted');
    const folders = vi.spyOn(fs, 'readdirSync').mockImplementation(((folder: fs.PathLike, options?: never) => {
      if (folder === room) return ['Finance', 'Restricted'];
      if (folder === restricted) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      return read(folder, options);
    }) as typeof fs.readdirSync);
    const describeSoon = vi.spyOn(backend.ai as ReturnType<typeof nodeAi>, 'describeSoon')
      .mockImplementation(() => undefined);
    try {
      await writeLinks(backend);
      const { families } = val(await backend.docs.families!(DEAL));
      const linkedFamily = families.find(({ mode }) => mode === 'linked')!;
      const drafts = val(await backend.docs.drafts(DEAL, first.docId));
      expect(linkedFamily.drafts.map(({ docId }) => docId)).toEqual([first.docId, current.docId]);
      expect(drafts.map(({ docId }) => docId)).toEqual([first.docId, current.docId]);
      expect(linkedFamily.drafts[1]).toMatchObject({ path: `vdr/${closed.rel}`, current: true, gone: false });
      expect(drafts[1]).toMatchObject({ doc: closed.name, folder: 'vdr/Restricted', current: true, gone: false });
      expect(linkedFamily.drafts[0].clues).toContainEqual({ kind: 'Stated version (model reading, p. 1)',
        text: 'First draft' });
      expect(drafts[0].clues).toEqual(linkedFamily.drafts[0].clues);
      const visible = [
        { kind: 'File name', text: closed.name },
        { kind: 'Folder', text: 'vdr/Restricted' },
      ];
      const expected = copy ? [
        ...visible,
        { kind: 'Stated version (model reading, p. 2)', text: 'Confidential execution draft' },
        { kind: 'created', text: at },
        { kind: 'Property Title', text: 'Confidential financing terms' },
      ] : visible;
      expect.soft(linkedFamily.drafts[1].clues).toEqual(expected);
      expect.soft(drafts[1].clues).toEqual(expected);
      val(await backend.docs.queueFamilyDescriptions!(DEAL, [current.docId, first.docId]));
      expect(describeSoon.mock.calls).toEqual([[DEAL, copy ? [current.docId, first.docId] : [first.docId]]]);
    } finally {
      describeSoon.mockRestore();
      folders.mockRestore();
      await backend.close();
    }
  });

it('rebuilds document kinds after a stored attachment changes', async () => {
  const previous = shown(30, 'Legal', 'Facility Agreement v1.pdf');
  const revised = shown(31, 'Legal', 'Facility Agreement v2.pdf');
  const line = shown(32, 'Legal', 'Facility Agreement v1 vs Facility Agreement v2.pdf');
  Object.assign(line, markedAgainst());
  const selected = linked(revised.docId, '', true);
  const choice = { ...selected, link: { ...selected.link, mode: 'auto' as const, family: null } };
  const records = [previous, revised, line, ...baseRoom()];
  const { ai, turns } = chat(() => ({ text: 'OK', sources: [] }), { d1: records }, {
    linksNow: () => [choice], turn: () => ({ text: 'OK', sources: [] }),
  });
  const run = () => ai.answer(ask('Read the comparison', {
    attachments: [{ doc: line.name, docId: line.docId }],
  }));
  val(await run());
  expect(sentNames(turns.at(-1)!)).not.toContain(revised.name);
  Object.assign(line, markedAgainst(revised));
  val(await run());
  expect(sentNames(turns.at(-1)!)).toContain(revised.name);
});

it.each([
  { side: 'revised', route: 'attachment' },
  { side: 'original', route: 'attachment' },
  { side: 'revised', route: 'search' },
  { side: 'revised', route: 'folder' },
])('keeps a comparison’s closed $side draft out of chat prompts on $route', async ({ side, route }) => {
  const closed = shown(33, 'Restricted', 'Confidential Signed Facility.pdf');
  const line = shown(34, 'Legal', 'Comparison.pdf');
  Object.assign(line, side === 'revised' ? markedAgainst(closed, first) : markedAgainst(first, closed));
  const records = [first, closed, line];
  const fixture = chat(() => ({ text: 'OK', sources: [] }), { d1: records }, {
    linksNow: () => [linked(first.docId, first.docId, false), linked(closed.docId, first.docId, false)],
    docs: withEvidenceDocs({
      records: () => records,
      attachedRoom: () => 'Attachments',
      // Like the real document adapter, a closed folder can supply metadata but not file bytes.
      wanted: async (_dealId, ids) => records
        .filter(({ docId }) => docId !== closed.docId && ids.includes(docId))
        .map(({ docId, name }) => ({ docId, name, read: () => new TextEncoder().encode(name) })),
      shut: (_dealId, ids) => ids.includes(closed.docId) ? new Map([[closed.docId, 'vdr/Restricted']]) : new Map(),
    }),
    turn: (call) => {
      if (isFirstTurn(call) && route === 'search') return searchFor('Comparison');
      if (isFirstTurn(call) && route === 'folder') return { tool: 'folder', folder: 'vdr/Legal' };
      return { text: 'OK', sources: [] };
    },
  });
  try {
    const attachments = route === 'attachment' ? [{ doc: line.name, docId: line.docId }] : [];
    val(await fixture.ai.answer(ask('Read the comparison', { attachments })));
    expect(fixture.turns.length).toBeGreaterThan(0);
    const calls = [...fixture.turns, ...fixture.calls];
    for (const turn of calls) {
      expect(turn.prompt).not.toContain(closed.name);
      expect(turn.prompt).not.toContain(closed.docId);
      expect(sentNames(turn)).not.toContain(closed.name);
    }
    const sent = new Set(fixture.turns.flatMap(sentNames));
    expect(sent.has(line.name)).toBe(side === 'original');
    if (side === 'original') {
      expect(sent.has(first.name)).toBe(true);
    } else {
      expect(calls.map(({ prompt }) => prompt).join('\n')).toContain('The clean draft is in a closed folder.');
    }
  } finally {
    await fixture.ai.close();
  }
});
