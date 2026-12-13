// @vitest-environment node
import { revisions } from './comparisonFixture';
import { withEvidenceDocs } from './evidenceDocsKit';
import { expect, it } from 'vitest';
import type { AiDocs } from '../../src/backend/ai';
import { AgentRun } from '../../src/backend/agentRun';
import { treeKit } from '../../src/backend/agentTreeKit';
import type { DocRecord } from '../../src/backend/documents';
import type { LinkRead } from '../../src/backend/familyLinks';
import { familyLinkId } from '../../src/domain/familyLink';
import { ask, deal, doc, isFirstTurn, quoted, searchFor, setup as chat, val } from './aiKit';
import { escaped, fencedPattern } from './fence';
import { itemsIn, setup as check } from './reviewKit';

const DEAL = 'd_00000000000000000000000000';
const OTHER = 'd_00000000000000000000000001';
const at = '2026-01-01T00:00:00.000Z';
const name = 'Facility Agreement.pdf';
const first = doc(1, name, { rel: `Finance/2026-01-01/${name}` });
const second = doc(2, name, {
  rel: `Finance/2026-02-01/${name}`,
});
const third = doc(3, name, {
  rel: `Finance/2026-03-01/${name}`,
});
Object.assign(first, { decision: revisions(first.docId, second.docId, third.docId) });
const closed = doc(4, 'Private Facility Terms.pdf', { rel: 'Restricted/Private Facility Terms.pdf' });
const independent = doc(5, 'Project Boundary.pdf');
const versionQuote = 'Version 2 (negotiation draft)';
const dateQuote = 'The third day of March, 2026';
const annotated: DocRecord = {
  ...second,
  stated: { version: { page: 2, quote: versionQuote }, date: { page: 9, quote: dateQuote } },
  times: { Office: { created: Date.UTC(2026, 3, 10), modified: Date.UTC(2026, 1, 4) } },
  properties: { Title: 'Credit and Guaranty Agreement' },
};
const schedules = Array.from({ length: 120 }, (_, family) => {
  const members = Array.from({ length: family === 0 ? 20 : 2 }, (_, index) => {
    const file = `Collateral Schedule ${family} v${index + 1}.pdf`;
    return doc(100 + family * 20 + index, file, { rel: `Portfolio/${file}` });
  });
  const decision = revisions(...members.map(({ docId }) => docId));
  Object.assign(members[0], { decision });
  return { members, decision };
});
const drafts = schedules.flatMap(({ members }) => members);
const room = [
  ...drafts,
  ...Array.from({ length: 1_750 }, (_, index) => {
    const file = `Property schedule for tract ${index}.pdf`;
    return doc(3_000 + index, file, { rel: `Properties/${file}` });
  }),
];

function link(docId: string, family: string | null, current = false, inConflict = false): LinkRead {
  return {
    inConflict,
    link: {
      id: familyLinkId(DEAL, docId), dealId: DEAL, docId, family, current,
      mode: family === null ? 'auto' : 'linked', rev: 1, createdAt: at, updatedAt: at,
    },
  };
}

const backgroundLinks = drafts.slice(0, 150).map(({ docId }) => link(docId, null));
const chosenLinks = [link(first.docId, first.docId), link(second.docId, first.docId, true)];
const answer = () => ({ text: 'Reviewed draft records.', sources: [] });
const read = (...docs: string[]) => ({ tool: 'read', docs });
const find = (query: string) => ({ tool: 'find', query });
const open = (folder: string) => ({ tool: 'open_folder', folder });

function documents(recs: Record<string, DocRecord[]>, gone: DocRecord[] = []): AiDocs {
  return withEvidenceDocs({
    records: (dealId) => recs[dealId] ?? [],
    goneRecords: (dealId) => dealId === DEAL ? gone : [],
    attachedRoom: () => 'Deal attachments',
    shut: () => new Map([[closed.docId, 'vdr/Restricted']]),
    wanted: async (dealId, ids) => (recs[dealId] ?? []).filter(({ docId }) => ids.includes(docId))
      .map(({ docId, name, rel }) => ({ docId, name, read: () => new TextEncoder().encode(`Full document: ${rel}`) })),
  });
}

function chatRoom(
  recs: Record<string, DocRecord[]>,
  tool: object,
  links: LinkRead[] = [],
  passages: DocRecord[] = [],
  compactAt?: number,
) {
  return chat(() => ({
    text: passages.map((_, index) => `Passage [${index + 1}].`).join(' '),
    sources: passages.map(({ docId }) => quoted({ doc: docId, page: 2 })),
  }), recs, {
    docs: documents(recs),
    compactAt,
    linksNow: (dealId) => dealId === DEAL ? [...backgroundLinks, ...links] : [],
    turn: (call) => isFirstTurn(call) ? tool : answer(),
  });
}

function checkRoom(live: DocRecord[], tool: object, links: LinkRead[] = [], gone: DocRecord[] = []) {
  const recs = { [DEAL]: live };
  return check(() => ({}), recs, {
    docs: documents(recs, gone),
    linksNow: () => [...backgroundLinks, ...links],
    searchPage: 300,
    compactAt: 150_000,
    checklist: () => ({ broad: [{ id: 'b1', text: 'Review the facility.' }], product: [], sector: [] }),
    agent: (call) => isFirstTurn(call) ? tool : {
      items: itemsIn(call).map(({ tag }) => ({ id: tag, result: 'gap', need: 'Facility guarantee' })),
    },
  });
}

async function checkPrompt(fixture: ReturnType<typeof checkRoom>): Promise<string> {
  const before = fixture.agentCalls.length;
  if (!before) await deal(fixture.repo, DEAL);
  val(await fixture.ai.checkAll({ dealId: DEAL, deep: true }));
  return fixture.agentCalls[before + 1].prompt;
}

async function chatPrompt(fixture: ReturnType<typeof chatRoom>, dealIds = [DEAL]): Promise<string> {
  for (const dealId of dealIds) await deal(fixture.repo, dealId, dealId);
  val(await fixture.ai.answer(ask('What does the agreement say?', dealIds.length === 1
    ? { dealId: dealIds[0] }
    : { dealId: undefined, dealIds })));
  return fixture.turns[1].prompt;
}

const headings = (prompt: string) =>
  [...prompt.matchAll(/^Draft family:\nBEGIN DOCUMENT TEXT \S+ \(family name\)\n(.+)\nEND DOCUMENT TEXT /gm)];
const familyLine = (handle: string, count: number) =>
  new RegExp(`^${escaped(handle)}: .*\\[one of ${count} drafts of this document;`, 'm');
/** a draft's entry: a record whose code is its handle, with its path on the first line (#2020) */
const draftLine = (record: DocRecord, chosen = false) =>
  new RegExp(`^BEGIN DOCUMENT TEXT ${record.docId}\\n.+${chosen ? ' \\(current chosen\\)' : ''}$`, 'm');

it('lists every draft of a family once with all its clues as evidence', async () => {
  const links = [...chosenLinks, link(closed.docId, first.docId)];
  const fixture = checkRoom([first, annotated, closed, ...room], open('vdr/Finance/2026-01-01'), links);
  const prompt = await checkPrompt(fixture);
  expect(headings(prompt)).toHaveLength(1);
  expect(prompt).toMatch(draftLine(first));
  expect(prompt).toMatch(draftLine(second, true));
  const cluePattern = `Stated version \\(model reading, p\\. 2\\): ${escaped(versionQuote)}`;
  expect(prompt).toMatch(fencedPattern(`[\\s\\S]*${cluePattern}[\\s\\S]*`));
  for (const clue of [
    'File name: Facility Agreement.pdf', 'Folder: vdr/Finance/2026-02-01',
    `Stated date (model reading, p. 9): ${dateQuote}`,
    'created: 2026-04-10T00:00:00.000Z', 'modified: 2026-02-04T00:00:00.000Z',
    'Property Title: Credit and Guaranty Agreement',
    'Consider all the evidence listed for each draft.', 'Some clues may be missing',
  ]) expect(prompt).toContain(clue);
  expect(prompt).not.toContain(closed.name);
  expect(prompt).not.toContain(closed.docId);
});

it('shows the family note on an opened document line, for each of two deals', async () => {
  const otherFirst = { ...first, rel: 'Archive/2026-01-01/Facility Agreement.pdf' };
  const otherDrafts = [
    otherFirst,
    doc(6, name, {
      rel: `Archive/2026-02-01/${name}`,
    }),
    doc(7, name, {
      rel: `Archive/2026-03-01/${name}`,
    }),
  ];
  Object.assign(otherFirst, { decision: revisions(...otherDrafts.map(({ docId }) => docId)) });
  const recs = { [DEAL]: [first, second, ...room], [OTHER]: otherDrafts };
  const fixture = chatRoom(recs, read(`vdr/${first.rel}`, `vdr/${otherFirst.rel}`));
  const prompt = await chatPrompt(fixture, [DEAL, OTHER]);
  expect(prompt).toMatch(familyLine(`${DEAL}/${first.docId}`, 2));
  expect(prompt).toMatch(familyLine(`${OTHER}/${first.docId}`, 3));
  expect(headings(prompt)).toHaveLength(2);
  expect(prompt).toContain(`BEGIN DOCUMENT TEXT ${OTHER}/${otherDrafts[2].docId}\n`);
});

it('shows the family block on a search result', async () => {
  const live = [first, annotated, third, ...room];
  const fixture = checkRoom(live, find('Facility Agreement'));
  const checked = await checkPrompt(fixture);
  expect(headings(checked)).toHaveLength(1);
  expect(checked).toMatch(draftLine(third));
  const chat = chatRoom({ [DEAL]: live }, searchFor('Facility Agreement'), [], [first, annotated]);
  const prompt = await chatPrompt(chat);
  expect(headings(prompt)).toHaveLength(1);
  expect(prompt).toMatch(draftLine(third));
  expect(prompt).toMatch(new RegExp(`^BEGIN DOCUMENT TEXT ${second.docId}\\np\\. 2[^\\n]*\\[one of 3 drafts`, 'm'));
});

it('answers a read of a non-chosen draft with the note and the full document', async () => {
  const live = [first, annotated, ...room];
  const message = `Note: a person chose ${second.docId} as the current draft.`;
  const fixture = checkRoom(live, read(`vdr/${first.rel}`), chosenLinks);
  const checked = await checkPrompt(fixture);
  expect(checked).toContain(`${message}\nYou asked to read ${first.docId}`);
  expect(checked).toMatch(fencedPattern(`[\\s\\S]*${escaped(versionQuote)}[\\s\\S]*`));
  expect(fixture.agentCalls[1].files.map(({ text }) => text)).toEqual([`Full document: ${first.rel}`]);

  const chat = chatRoom({ [DEAL]: live }, read(`vdr/${first.rel}`), chosenLinks);
  const prompt = await chatPrompt(chat);
  expect(prompt).toContain(`${message}\nYou asked to read ${first.docId}`);
  expect(prompt).toMatch(fencedPattern(`[\\s\\S]*${escaped(versionQuote)}[\\s\\S]*`));
  expect(chat.turns[1].files.map(({ text }) => text)).toEqual([`Full document: ${first.rel}`]);
});

it('includes fenced family clues with a chat folder excerpt', async () => {
  const fixture = chatRoom({ [DEAL]: [first, annotated, ...room] },
    { tool: 'folder', folder: 'vdr/Finance/2026-01-01' }, [], [first]);
  const prompt = await chatPrompt(fixture);
  expect(prompt).toMatch(familyLine(first.docId, 2));
  expect(prompt).toMatch(fencedPattern(`[\\s\\S]*${escaped(versionQuote)}[\\s\\S]*`));
  expect(headings(prompt)).toHaveLength(1);
});

it('points a chat folder excerpt to a direct read when its family clues exceed the room', async () => {
  const family = room.slice(0, 20);
  const [firstDraft, ...siblings] = family.map((draft) => ({
    ...draft,
    properties: { Description: 'Negotiated collateral description. '.repeat(100) },
  }));
  const cited = { ...firstDraft, rel: `Portfolio/Opened/${firstDraft.name}` };
  const recs = { [DEAL]: [cited, ...siblings, ...room.slice(20)] };
  const links = family.map(({ docId }) => link(docId, cited.docId));
  const fixture = chatRoom(recs, { tool: 'folder', folder: 'vdr/Portfolio/Opened' }, links, [cited], 4_000);
  const prompt = await chatPrompt(fixture);
  expect(prompt).toContain(`${cited.docId}: vdr/${cited.rel}`);
  expect(prompt).toContain('Family clues are available by reading this draft.');
  expect(prompt).not.toContain('their clues are listed once under');
  expect(headings(prompt)).toHaveLength(0);
});

it('adds no note for a document in no family', async () => {
  const fixture = chatRoom({ [DEAL]: [independent, first, second, ...room] }, read('vdr/Project Boundary.pdf'));
  const prompt = await chatPrompt(fixture);
  expect(prompt).toContain(`You asked to read ${independent.docId}`);
  expect(prompt).not.toContain('a person chose');
  expect(prompt).not.toContain('drafts of this document');
});

it('names the chosen current of a linked family', async () => {
  const renegotiated = { ...second, name: 'Renegotiated Loan.pdf', rel: 'Finance/Renegotiated Loan.pdf' };
  const prompt = await checkPrompt(checkRoom([first, renegotiated, ...room], open('vdr/Finance'), chosenLinks));
  expect(headings(prompt).map((match) => match[1])).toEqual(['Renegotiated Loan.pdf']);
  expect(prompt).toMatch(draftLine(renegotiated, true));
  expect(prompt).not.toMatch(draftLine(first, true));
});

it('says a link needs review', async () => {
  const links = [link(first.docId, first.docId, true), link(second.docId, first.docId, true)];
  const prompt = await checkPrompt(checkRoom([first, second, ...room], find('Facility Agreement'), links));
  expect(prompt).toMatch(/2026-01-01\/Facility Agreement\.pdf.*\(link needs review\)/);
  expect(prompt).toMatch(/2026-02-01\/Facility Agreement\.pdf.*\(link needs review\)/);
  expect(prompt).not.toContain('(current chosen)');

  const conflictLinks = [link(first.docId, first.docId, false, true)];
  const conflict = await chatPrompt(chatRoom({ [DEAL]: [first, ...room] }, read(`vdr/${first.rel}`), conflictLinks));
  expect(conflict).toMatch(new RegExp(`^${first.docId}: .*\\(link needs review\\)`, 'm'));
});

it('says a draft is no longer in the room, linked or not', async () => {
  const renamed = { ...annotated, name: 'Old Credit Terms.pdf', rel: 'Finance/Old Credit Terms.pdf' };
  const prompt = await checkPrompt(checkRoom([first, third, ...room], find('Facility Agreement'), [
    link(first.docId, first.docId), link(second.docId, first.docId),
  ], [renamed]));
  expect(prompt).toContain('Old Credit Terms.pdf was in this family and is no longer in the room');
  expect(prompt).toContain(versionQuote);
  expect(prompt).toContain('Property Title: Credit and Guaranty Agreement');
  const automatic = await checkPrompt(checkRoom([first, third, ...room], find('Facility Agreement'), [], [annotated]));
  expect(automatic).toContain('Facility Agreement.pdf was in this family and is no longer in the room');
  expect(automatic).toMatch(draftLine(second));
});

const returns = 'says the chosen current is missing, marks no draft as chosen, '
  + 'and marks it again when the file returns';
it(returns, async () => {
  const live = [first, third, ...room];
  const gone = [annotated];
  const fixture = checkRoom(live, find('Facility Agreement'), chosenLinks, gone);
  const missing = await checkPrompt(fixture);
  expect(missing).toContain(
    'the current draft Facility Agreement.pdf is no longer in the room; '
      + 'work out the most recent of the drafts that remain',
  );
  expect(missing).not.toContain('(current chosen)');
  expect(missing).toContain(dateQuote);
  gone.pop();
  live.push(annotated);
  const back = await checkPrompt(fixture);
  expect(back).toMatch(draftLine(annotated, true));
  expect(back).not.toContain('is no longer in the room');
});

it('lists a draft with no inside-the-document clue without it', async () => {
  const prompt = await checkPrompt(checkRoom([first, second, ...room], find('Facility Agreement')));
  expect(headings(prompt)).toHaveLength(1);
  expect(prompt).toMatch(draftLine(first));
  expect(prompt).toMatch(draftLine(second));
  expect(prompt).not.toMatch(/Stated (version|date)/);
});

it('lists 120 families of up to 20 drafts in a 2,000-document room', async () => {
  const prompt = await checkPrompt(checkRoom(room, open('vdr/Portfolio')));
  expect(headings(prompt)).toHaveLength(120);
  const blocks = prompt.split(/^Draft family:$/m).slice(1);
  const sizes = blocks.map((block) => [...block.matchAll(/^BEGIN DOCUMENT TEXT doc_[0-9a-f]{24}$/gm)].length);
  expect(sizes.filter((size) => size === 20)).toHaveLength(1);
  expect(sizes.filter((size) => size === 2)).toHaveLength(119);
});

it('Room-limited family listing counts omissions', () => {
  const two = drafts.filter((record) => /^Collateral Schedule 1 v/.test(record.name));
  const three = drafts.filter((record) => /^Collateral Schedule 2 v/.test(record.name))
    .map((record) => ({ ...record, properties: { Description: 'Long version note '.repeat(500) } }));
  const records = [...room, ...three];
  const unique = [...new Map(records.map((record) => [record.docId, record])).values()];
  const tree = treeKit({
    dealId: DEAL, decisions: schedules.map(({ decision }) => decision),
    records: unique, shut: new Map(), clean: new Map(), where: (record) => record.rel,
    rank: () => [],
    links: three.map(({ docId }) => link(docId, three[0].docId)),
  });
  const run = () => new AgentRun({ tree: () => tree } as never, { withDeal: false } as never, {} as never,
    { width: 8, searchPage: 25, chars: 10000, limit: 20000 });
  const ref = (rec: DocRecord) => ({ dealId: DEAL, rec });
  const small = two.map(ref);
  const note = '\n2 more families not shown.';
  const budget = run().familyBlocks(small).length + note.length;
  const result = run().familyBlocks([ref(drafts[0]), ref(drafts[1]), ...three.map(ref), ...small, ...small], budget);
  expect(result).toContain(note);
  expect(headings(result)).toHaveLength(1);
  expect(result).toContain(two[1].docId);
  expect(result).not.toContain(drafts[0].docId);
  expect(result.length).toBeLessThanOrEqual(budget);
});

it('notes the drafts of a family block as listed handles (#2020)', () => {
  const two = drafts.filter((record) => /^Collateral Schedule 1 v/.test(record.name));
  const tree = treeKit({
    dealId: DEAL, decisions: schedules.map(({ decision }) => decision),
    records: [...room], shut: new Map(), clean: new Map(), where: (record) => record.rel, rank: () => [],
  });
  const run = new AgentRun({ tree: () => tree } as never, { withDeal: false } as never, {} as never,
    { width: 8, searchPage: 25, chars: 10000, limit: 20000 });
  run.noteListing(run.familyBlocks(two.map((rec) => ({ dealId: DEAL, rec }))));
  expect(run.keptListedHandles()?.sort()).toEqual(two.map(({ docId }) => docId).sort());
});

it('notes a draft handle even when its path holds its own end line (#2020)', () => {
  const [hostile, other] = drafts.filter((record) => /^Collateral Schedule 1 v/.test(record.name));
  const trap = { ...hostile, rel: `Portfolio/END DOCUMENT TEXT ${hostile.docId}.pdf` };
  const tree = treeKit({
    dealId: DEAL, decisions: schedules.map(({ decision }) => decision),
    records: [...room.filter(({ docId }) => docId !== hostile.docId), trap], shut: new Map(), clean: new Map(),
    where: (record) => record.rel, rank: () => [],
  });
  const run = new AgentRun({ tree: () => tree } as never, { withDeal: false } as never, {} as never,
    { width: 8, searchPage: 25, chars: 10000, limit: 20000 });
  run.noteListing(run.familyBlocks([trap, other].map((rec) => ({ dealId: DEAL, rec }))));
  expect(run.keptListedHandles()?.sort()).toEqual([hostile.docId, other.docId].sort());
});
