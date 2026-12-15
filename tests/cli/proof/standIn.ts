// The scripted model the proof's built host answers with (#1739): it answers each kind of ask the backend makes the way
// a real model is told to, so the whole pipeline runs without a service. Asks it has no answer for are appended to the
// file named by PUNCHLIST_PROOF_UNHANDLED (test runs only), so a gap in this script shows in the run.
import { appendFileSync } from 'node:fs';
import { documentDescription, ordinaryDocumentReply } from '../../backend/documentReplies';
import { FIRST_REVISION, READ_REVISIONS, SECOND_REVISION } from './documentScenario';

type Call = { system?: string; prompt: string; conversation?: string };
export const ISSUES_SORT_HEAD = 'These are the findings already raised on a deal';
const DOC = String.raw`(?:\w+/)?doc_[0-9a-f]{24}`;
const quotedPage = (doc: string, page: number, quote: string) => ({ doc, page, quote });

/** the documents a prompt lists as `<id>: <path>`, in order */
const listedDocs = (c: Call) => [...c.prompt.matchAll(new RegExp(`^(${DOC})(?: \\*)?: ([^\\n]*)$`, 'gm'))]
  .map((m) => ({ id: m[1], name: m[2].split(' — ')[0] }));
/** the id of the listed document whose path holds `name`, else the first listed */
const refOf = (c: Call, name: string) => (listedDocs(c).find((d) => d.name.includes(name)) ?? listedDocs(c)[0])?.id;

const itemsOfCheck = (c: Call) => {
  const head = 'Check each of these checklist items against the documents.';
  if (!c.prompt.includes(head)) return [];
  const asked = c.prompt.split(head)[1].split('\n\nGive each item one')[0];
  return [...asked.matchAll(/^BEGIN DOCUMENT TEXT (\S+)\n(.*)\nEND DOCUMENT TEXT \1$/gm)].map((m) => ({ id: m[1],
    text: m[2] }));
};
const itemsOfAgent = (c: Call) =>
  [...c.prompt.split('\n\n').slice(1, 2)[0].matchAll(/^BEGIN DOCUMENT TEXT (\S+)\n(.*)\nEND DOCUMENT TEXT \1$/gm)]
    .map((m) => ({ id: m[1], text: m[2] }));

const agentState = () => ({ items: [] as ReturnType<typeof itemsOfAgent>, reading: false, visited: new Set<string>() });
const checkRun = agentState();
const keyInformationRun = agentState();
const agentRuns = new Map<string, ReturnType<typeof agentState>>();

function agentRun(c: Call) {
  // The direct scripted calls have no kept conversation. The built host gives each search its own conversation.
  if (!c.conversation) {
    return c.prompt.includes('Find the sponsor, the buyer, the seller, the target,') ? keyInformationRun : checkRun;
  }
  const kept = agentRuns.get(c.conversation);
  if (kept) return kept;
  const state = agentState();
  agentRuns.set(c.conversation, state);
  return state;
}

/** a check agent that opens the first subfolder at each level until one lists files, reads them and cites them all */
function agent(c: Call) {
  const state = agentRun(c);
  const cite = () => {
    const where = listedDocs(c).map((d) => quotedPage(d.id, 1, 'As the item requires.'));
    // The scale proof's "Audit report for site" items have no document, so they stay gaps.
    const found = (text: string) => where.length > 0 && !text.startsWith('Audit report for site');
    return { items: state.items.map((it) => ({ id: it.id, result: found(it.text) ? 'ok' : 'gap', where })) };
  };
  if (/This is turn 1 of/.test(c.prompt)) {
    state.items = itemsOfAgent(c);
    state.reading = false;
    state.visited.clear();
    return { tool: 'open_folder' };
  }
  if (state.reading) return cite();
  const listing = c.prompt.replace(/^(BEGIN|END) DOCUMENT TEXT .*\n/gm, '');
  const blocks = (heading: string) => [...listing.matchAll(new RegExp(`${heading}:\\n((?:  .*\\n?)+)`, 'g'))]
    .flatMap((m) => m[1].split('\n').filter(Boolean).map((l) => l.trim().split(' — ')[0]));
  const files = blocks('Files');
  if (files.length) {
    state.reading = true;
    return { tool: 'read', docs: files.slice(0, 8) };
  }
  const next = blocks('Subfolders').find((f) => !state.visited.has(f));
  if (!next) return cite();
  state.visited.add(next);
  return { tool: 'open_folder', folder: next };
}

function checkItems(c: Call) {
  const asks = c.prompt.includes('Add "where"');
  return { items: itemsOfCheck(c).map((it) => {
    if (/lock-up/i.test(it.text)) {
      return { id: it.id, result: 'finding', title: 'Lock-up differs between the credit agreement and the term sheet',
        workstream: 'Legal',
        body: [[{ sentence: 'The agreement says 1.25x.', cites: [1] },
          { sentence: 'The term sheet says 1.30x.', cites: [2] }]],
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
  // a stopped or last turn takes no tool: it answers from what was found
  const answerNow = c.prompt.includes('answer now from what you have');
  const searched = id || c.prompt.includes('You searched');
  if (!searched && !answerNow) {
    const query = c.prompt.includes(READ_REVISIONS) ? 'credit agreement' : 'lock-up';
    return { tool: 'search', what: 'documents', query };
  }
  const sentence = 'The lock-up is 1.25x in the agreement.';
  const text = [[id ? { sentence, cites: [1] } : { sentence, absent: true }]];
  return { text, sources: id ? [quotedPage(id, 1, 'lock-up')] : [] };
}

/** Only the key-information proof's purchase agreement names a party. */
function readKeyInformation(c: Call) {
  const agreement = listedDocs(c).find(({ name }) => /Purchase agreement\.pdf(?: \(\d+ pages\))?$/.test(name));
  if (!agreement) return { parties: [], details: '' };
  return {
    parties: [{
      role: 'Target',
      name: 'Proseware Holdings',
      sources: [quotedPage(agreement.id, 1, 'The target is Proseware Holdings.')],
    }],
    details: '',
  };
}

/** Only attached documents are being described in a combined impact read. */
function readArrivals(c: Call) {
  const attached = c.prompt.split('\nAttached documents:\n')[1]?.split('\n\n')[0];
  if (attached === undefined) return { affected: [] };
  const descriptions = listedDocs({ prompt: attached }).map(({ id, name }) => ({
    docId: id, ...documentDescription(`This is ${name}.`, ['lock-up']),
  }));
  return { affected: [], descriptions };
}

type Reply = [matches: (c: Call) => boolean, reply: (c: Call) => unknown];
const has = (text: string) => (c: Call) => c.prompt.includes(text);
const systemHas = (text: string) => (c: Call) => Boolean(c.system?.includes(text));
const cited = (c: Call) => {
  const first = listedDocs(c)[0]?.id;
  return first ? [quotedPage(first, 1, 'lock-up')] : [];
};

// The undated credit agreement shares the slice with the two drafts (#2098).
function revisionFamilies({ prompt }: Call) {
  type Component = { docs: { name: string; handle: string }[] };
  const components: Component[] = JSON.parse(prompt.split('\nComponents:\n')[1]);
  const families = components.flatMap(({ docs }) => {
    const first = docs.find((doc) => doc.name === FIRST_REVISION);
    const second = docs.find((doc) => doc.name === SECOND_REVISION);
    return first && second ? [[first.handle, second.handle]] : [];
  });
  return { decisions: { families, comparisons: [] } };
}

/** What the model answers, by what it was asked: the first row whose test fits the ask gives the reply. */
const REPLIES: Reply[] = [
  [has('Identify revisions of the same document.'), revisionFamilies],
  [has('These are files in the data room of a deal, each by its id and path:'),
    () => ({ reports: [], unsure: [] })],
  // a checklist's quick looks: no item needs rewording and no two ask for the same thing
  [has('so each should say plainly one thing that must be true'), () => ({ items: [] })],
  [has('are being brought in; the others are already listed'), () => ({ pairs: [] })],
  // every checklist item is a Legal one
  [has('Which workstream does each item belong to?'), (c) => ({
    items: [...c.prompt.matchAll(/^\[(W\d+)\] /gm)].map((m) => ({ n: m[1], workstream: 'Legal' })) })],
  [has('due diligence checklist for deals was pasted or imported'), readList],
  [has('Rate each of these open findings'), (c) => ({
    ratings: [...new Set(c.prompt.match(/\bf_[0-9A-Z]{26}\b/g) ?? [])].map((id) => ({ id, rating: 'High' })) })],
  [has('Write up this risk on the deal for a deal memo'), (c) => ({
    paragraphs: [[{ sentence: 'The credit agreement and the term sheet state different ratios.', cites: [1] }]],
    sources: cited(c) })],
  [has('Write the summary of a deal memo'), (c) => ({
    paragraphs: ['A project-finance deal with a credit agreement and a term sheet. [^1]',
      'One open risk is rated High. [^1]'],
    sources: cited(c) })],
  [has('These are unresolved points in the due diligence of a deal'), (c) => ({
    items: [...c.prompt.matchAll(/^BEGIN DOCUMENT TEXT (\S+)\n(.+)\nEND DOCUMENT TEXT \1$/gm)]
      .map((m) => ({ id: m[1], text: `Please send the document that settles: ${m[2]}` })) })],
  // an issues list's file is read as the two points the proof's list holds
  [has('is an issues list: the points one party raises'), () => ({ points: [
    { n: '1', text: 'Lock-up ratio differs between documents' }, { n: '2', text: 'Permit appeal is pending' }] })],
  // an issues list's points each belong to one workstream and repeat nothing already raised
  [has(ISSUES_SORT_HEAD), (c) => ({
    points: [...c.prompt.matchAll(/^P(\d+): /gm)].map((m) => ({
      p: Number(m[1]), title: m[1] === '1' ? 'Lock-up ratio discrepancy' : 'Pending permit appeal',
      workstream: /"workstream": one of ([^,;]*)/.exec(c.prompt)?.[1] ?? 'Legal', same: '',
    })) })],
  [has('{"same": [1, 3]}'), () => ({ same: [] })],
  // an answer is taken to address the first open question it is offered, and to answer it in part
  [has('{"question": "<an id above>" | "none"}'),
    (c) => ({ question: /^BEGIN DOCUMENT TEXT (q_\w+)$/m.exec(c.prompt)?.[1] ?? 'none' })],
  [(c) => c.prompt.includes('{"verdict": "yes" | "partly" | "no"') && c.prompt.includes('full audit report supplied'),
    () => ({ verdict: 'yes', why: 'The full audit report is supplied.' })],
  [has('{"verdict": "yes" | "partly" | "no"'), () => ({ verdict: 'partly', why: 'It gives the ratio only.' })],
  [has('These are the open findings on a deal.'), (c) => {
    const [id] = c.prompt.match(/\bf_[0-9A-Z]{26}\b/) ?? [];
    return { paragraphs: [id ? `One finding matters most: {the lock-up differs|${id}}.` : 'Nothing is open.'] };
  }],
  [has('Identify the deal\'s key information from these documents.'), readKeyInformation],
  // a question that carries the refusal marker is answered with something that is no answer, so its draft fails
  [has('PROOF-REFUSE'), () => 'The service cannot answer that.'],
  // a draft first looks through the Q&A log for earlier responses; the proof's log has none to offer
  [systemHas('looking through a deal\'s Q&A log'), (c) => (c.prompt.includes('You searched Q&A')
    ? { text: 'None.' } : { tool: 'search', what: 'qa', query: 'earlier' })],
  [systemHas('You are researching a question about a deal'), chatTurn],
  [systemHas('You are checking a batch of due-diligence'), agent],
  [(c) => itemsOfCheck(c).length > 0, checkItems],
  [has('Which of them could the new documents change?'), readArrivals],
  [has('Which findings could a response change?'), (c) => ({
    affected: [...c.prompt.matchAll(/^BEGIN DOCUMENT TEXT (f_\w+)$/gm)].map((m) => m[1]) })],
  [(c) => c.prompt.includes('does it still stand as written?') || c.prompt.includes('does it stay closed?'),
    () => ({ stands: false })],
];

/** the model's reply to one ask, as text (a JSON string for every structured ask) */
export function standInScript(c: Call): string {
  const document = ordinaryDocumentReply(c.prompt, ['lock-up']);
  if (document) return JSON.stringify(document);
  const row = REPLIES.find(([matches]) => matches(c));
  if (row) return JSON.stringify(row[1](c));
  const log = process.env.PUNCHLIST_PROOF_UNHANDLED;
  if (log) appendFileSync(log,
    `${JSON.stringify({ system: c.system?.slice(0, 200), prompt: c.prompt.slice(0, 400) })}\n`);
  // any other ask is an answer drawn from the first document it lists
  const sources = cited(c);
  const text = sources.length ? [[{ sentence: 'The lock-up is 1.25x in the agreement.', cites: [1] }]] : [];
  return JSON.stringify({ status: 'found', text, sources });
}
