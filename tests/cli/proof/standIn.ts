// The scripted model the proof's built host answers with (#1739): it answers each kind of ask the backend makes the way
// a real model is told to, so the whole pipeline runs without a service. Asks it has no answer for are appended to the
// file named by PUNCHLIST_PROOF_UNHANDLED (test runs only), so a gap in this script shows in the run.
import { appendFileSync } from 'node:fs';

type Call = { system?: string; prompt: string };
const DOC = String.raw`(?:\w+/)?doc_[0-9a-f]{24}`;
const quotedPage = (doc: string, page: number, quote: string) => ({ doc, page, quote });

/** the documents a prompt lists as `<id>: <path>`, in order */
const listedDocs = (c: Call) => [...c.prompt.matchAll(new RegExp(`^(${DOC})(?: \\*)?: ([^\\n]*)$`, 'gm'))]
  .map((m) => ({ id: m[1], name: m[2].split(' — ')[0] }));
/** the id of the listed document whose path holds `name`, else the first listed */
const refOf = (c: Call, name: string) => (listedDocs(c).find((d) => d.name.includes(name)) ?? listedDocs(c)[0])?.id;

const itemsOfCheck = (c: Call) => {
  const head = 'Check each of these checklist items, each with its id, against the documents:\n';
  if (!c.prompt.includes(head)) return [];
  const asked = c.prompt.split(head)[1].split('\n\nGive each item one')[0];
  return [...asked.matchAll(/^(\S+): (.*)$/gm)].map((m) => ({ id: m[1], text: m[2] }));
};
const itemsOfAgent = (c: Call) =>
  [...c.prompt.split('\n\n').slice(1, 2)[0].matchAll(/^(\S+): (.*)$/gm)].map((m) => ({ id: m[1], text: m[2] }));

let agentItems: { id: string; text: string }[] = [];
let reading = false;
const visited = new Set<string>();
/** a check agent that opens the first subfolder at each level until one lists files, reads them and cites them all */
function agent(c: Call) {
  const cite = () => {
    const where = listedDocs(c).map((d) => quotedPage(d.id, 1, 'As the item requires.'));
    return { items: agentItems.map((it) => ({ id: it.id, result: where.length ? 'ok' : 'gap', where })) };
  };
  if (/This is turn 1 of/.test(c.prompt)) {
    agentItems = itemsOfAgent(c);
    reading = false;
    visited.clear();
    return { tool: 'open_folder' };
  }
  if (reading) return cite();
  const listing = c.prompt.replace(/^(BEGIN|END) DOCUMENT TEXT .*\n/gm, '');
  const blocks = (heading: string) => [...listing.matchAll(new RegExp(`${heading}:\\n((?:  .*\\n?)+)`, 'g'))]
    .flatMap((m) => m[1].split('\n').filter(Boolean).map((l) => l.trim().split(' — ')[0]));
  const files = blocks('Files');
  if (files.length) {
    reading = true;
    return { tool: 'read', docs: files.slice(0, 8) };
  }
  const next = blocks('Subfolders').find((f) => !visited.has(f));
  if (!next) return cite();
  visited.add(next);
  return { tool: 'open_folder', folder: next };
}

function checkItems(c: Call) {
  const asks = c.prompt.includes('Add "where"');
  return { items: itemsOfCheck(c).map((it) => {
    if (/lock-up/i.test(it.text)) {
      return { id: it.id, result: 'finding', title: 'Lock-up differs between the credit agreement and the term sheet',
        workstream: 'Legal', body: ['The agreement says 1.25x. [1] The term sheet says 1.30x. [2]'],
        next: 'Ask counsel which is right.',
        sources: [{ doc: refOf(c, 'Credit Agreement'), page: 1 }, { doc: refOf(c, 'Term sheet'), page: 1 }] };
    }
    if (/signed/i.test(it.text)) {
      return { id: it.id, result: 'ok',
        ...(asks ? { where: [quotedPage(refOf(c, 'Term sheet') ?? '', 1, 'term sheet')] } : {}) };
    }
    return { id: it.id, result: 'more', need: 'The model audit report' };
  }) };
}

/** a pasted checklist: a line that starts with "Section:" is a heading, every other line is one item */
function readList(c: Call) {
  const lines = [...c.prompt.matchAll(/^\[(L\d+)\] (.*)$/gm)].map((m) => ({ handle: m[1], text: m[2] }));
  const named = (heading: boolean) =>
    lines.filter((l) => l.text.startsWith('Section:') === heading).map((l) => l.handle);
  return { lines: { section: named(true), subsection: [], item: named(false), more: [], columns: [], left: [] } };
}

/** the chat agent: it searches the documents once, then answers citing the first document the results name */
function chatTurn(c: Call) {
  const [id] = c.prompt.match(new RegExp(DOC, 'g')) ?? [];
  if (!id && !c.prompt.includes('You searched')) return { tool: 'search', what: 'documents', query: 'lock-up' };
  return { text: 'The lock-up is 1.25x in the agreement. [1]', sources: id ? [quotedPage(id, 1, 'lock-up')] : [] };
}

/** the model's reply to one ask, as text (a JSON string for every structured ask) */
export function standInScript(c: Call): string {
  const json = (value: unknown) => JSON.stringify(value);
  if (c.prompt.startsWith('Describe the document ')) {
    const name = /Describe the document (.*)\.\n/.exec(c.prompt)?.[1] ?? 'it';
    return json({ summary: `This is ${name}.`, keywords: ['lock-up'] });
  }
  // a checklist's quick looks: no item needs rewording and no two ask for the same thing
  if (c.prompt.includes('so each should say plainly one thing that must be true')) return json({ items: [] });
  if (c.prompt.includes('are being brought in; the others are already listed')) return json({ pairs: [] });
  if (c.prompt.includes('due diligence checklist for project-finance deals was pasted or imported')) {
    return json(readList(c));
  }
  if (c.prompt.includes('Rate each of these open findings')) {
    const ids = [...new Set(c.prompt.match(/\bf_[0-9A-Z]{26}\b/g) ?? [])];
    return json({ ratings: ids.map((id) => ({ id, rating: 'High' })) });
  }
  if (c.prompt.includes('Write up this risk on the deal for a deal memo')) {
    const first = listedDocs(c)[0]?.id;
    return json({ paragraphs: ['The credit agreement and the term sheet state different lock-up ratios. [1]'],
      sources: first ? [quotedPage(first, 1, 'lock-up')] : [] });
  }
  if (c.prompt.includes('Write the summary of a deal memo')) {
    const first = listedDocs(c)[0]?.id;
    return json({ paragraphs: ['A project-finance deal with a credit agreement and a term sheet. [1]',
      'One open risk is rated High. [1]'],
      sources: first ? [quotedPage(first, 1, 'lock-up')] : [] });
  }
  if (c.prompt.includes('These are unresolved points in the due diligence of a project-finance deal')) {
    const lines = [...c.prompt.matchAll(/^(\S+): (.+)$/gm)].filter((m) => !m[1].endsWith('.'));
    return json({ items: lines.map((m) => ({ id: m[1], text: `Please send the document that settles: ${m[2]}` })) });
  }
  // an issues list's file is read as the two points the proof's list holds
  if (c.prompt.includes('is an issues list: the points one party raises')) {
    return json({ points: [{ n: '1', text: 'Lock-up ratio differs between documents' }, { n: '2',
      text: 'Permit appeal is pending' }] });
  }
  // an issues list's points each belong to Legal and repeat nothing already raised
  if (c.prompt.includes('{"points": [{"p": 1, "workstream"')) {
    const asked = [...c.prompt.matchAll(/^P(\d+): /gm)].map((m) => Number(m[1]));
    const workstream = /"workstream": one of ([^,;]*)/.exec(c.prompt)?.[1] ?? 'Legal';
    return json({ points: asked.map((p) => ({ p, workstream, same: '' })) });
  }
  if (c.prompt.includes('{"same": [1, 3]}')) return json({ same: [] });
  // an answer is taken to address the first open question it is offered, and to answer it in part
  if (c.prompt.includes('{"question": "<an id above>" | "none"}')) {
    return json({ question: /^(q_\w+):/m.exec(c.prompt)?.[1] ?? 'none' });
  }
  if (c.prompt.includes('{"verdict": "yes" | "partly" | "no"')) return json({ verdict: 'partly',
    why: 'It gives the ratio only.' });
  if (c.prompt.includes('These are the open findings on a deal:')) {
    const [id] = c.prompt.match(/\bf_[0-9A-Z]{26}\b/) ?? [];
    return json({ paragraphs: [id ? `One finding matters most: {the lock-up differs|${id}}.` : 'Nothing is open.'] });
  }
  // a draft first looks through the Q&A log for earlier responses; the proof's log has none to offer
  if (c.system?.includes('looking through a deal\'s Q&A log')) {
    return json(c.prompt.includes('You searched Q&A') ? { text: 'None.' } : { tool: 'search', what: 'qa',
      query: 'earlier' });
  }
  if (c.system?.includes('You are researching a question about a project-finance deal')) return json(chatTurn(c));
  if (c.system?.includes('You are checking a batch of due-diligence')) return json(agent(c));
  if (itemsOfCheck(c).length) return json(checkItems(c));
  if (c.prompt.includes('Which of them could the new documents change?')) return json({ items: [], findings: [] });
  if (c.prompt.includes('Which findings could a response change?')) {
    return json({ affected: [...c.prompt.matchAll(/^(f_\w+):/gm)].map((m) => m[1]) });
  }
  if (c.prompt.includes('does it still stand as written?') || c.prompt.includes('does it stay closed?')) {
    return json({ stands: false });
  }
  const log = process.env.PUNCHLIST_PROOF_UNHANDLED;
  if (log) appendFileSync(log,
    `${JSON.stringify({ system: c.system?.slice(0, 200), prompt: c.prompt.slice(0, 400) })}\n`);
  // any other ask is an answer drawn from the first document it lists
  const first = listedDocs(c)[0]?.id;
  return json({ status: 'found', text: 'The lock-up is 1.25x in the agreement. [1]',
    sources: first ? [quotedPage(first, 1, 'lock-up')] : [] });
}
