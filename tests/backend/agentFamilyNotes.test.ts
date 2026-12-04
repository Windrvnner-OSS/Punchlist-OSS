// @vitest-environment node
import { expect, it } from 'vitest';
import type { AiDocs } from '../../src/backend/ai';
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
const second = doc(2, name, { rel: `Finance/2026-02-01/${name}` });
const third = doc(3, name, { rel: `Finance/2026-03-01/${name}` });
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
const drafts = Array.from({ length: 120 }, (_, family) =>
  Array.from({ length: family === 0 ? 20 : 2 }, (_, index) => {
    const file = `Collateral Schedule ${family} v${index + 1}.pdf`;
    return doc(100 + family * 20 + index, file, { rel: `Portfolio/${file}` });
  })).flat();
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
  return {
    records: (dealId) => recs[dealId] ?? [],
    goneRecords: (dealId) => dealId === DEAL ? gone : [],
    attachedRoom: () => 'Deal attachments',
    shut: () => new Map([[closed.docId, 'vdr/Restricted']]),
    wanted: async (dealId, ids) => (recs[dealId] ?? []).filter(({ docId }) => ids.includes(docId))
      .map(({ docId, name, rel }) => ({ docId, name, read: () => new TextEncoder().encode(`Full document: ${rel}`) })),
  };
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

const headings = (prompt: string) => [...prompt.matchAll(/^Draft family: (.+)$/gm)];
const familyLine = (handle: string, count: number) =>
  new RegExp(`^${escaped(handle)}: .*\\[one of ${count} drafts of this document;`, 'm');
const draftLine = (record: DocRecord, chosen = false) =>
  new RegExp(`^  ${record.docId}: .+${chosen ? ' \\(current chosen\\)' : ''}$`, 'm');

it('lists every draft of a family once with all its clues, main clues and supporting clues alike', async () => {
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
    'Property Title: Credit and Guaranty Agreement', 'No main clue outranks another', 'Some clues may be missing',
  ]) expect(prompt).toContain(clue);
  expect(prompt).not.toContain(closed.name);
  expect(prompt).not.toContain(closed.docId);
});
