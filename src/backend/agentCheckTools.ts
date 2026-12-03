/**
 * What the check agent (agentCheckLoop.ts) tells its model and what its two tree tools answer: `open_folder` shows the
 * direct contents of one folder and `find` searches the whole data room by names, paths and summaries, each a page at
 * a time and neither ever giving a document's text. `read` is the chat agent's (agentRun.ts), over the documents this
 * person may open.
 */
import type { ToolSpec } from './service';
import type { AgentRun } from './agentRun';
import type { DealDoc } from './agentKit';
import type { TreeKit } from './agentTreeKit';
import { openFolder, type DocLine, type FolderView } from './agentTree';
import { findPage } from './agentBatches';
import { noun, oneLine, quoted } from './agentPrompts';

const ROLE = 'You are checking a batch of due-diligence checklist items against a deal\'s data room. '
  + 'You work in turns. Use the latest version of a document unless asked for an older one.';
const CITE_RULE = 'Cite only documents listed under "Documents opened so far", by their ids, with the page, or the '
  + 'sheet and cell, and a few words quoted from it.';
const FOLDER_HELP = 'Open one folder of the data room: you see only what is directly in it, its subfolders (each with '
  + 'the number of documents under it at any depth) and its files (each with its summary, where there is one, and a '
  + 'note when it is one of several drafts of one document). Leave "folder" out for the top level. Give "page" for '
  + 'the next page.';
const FIND_HELP = 'Search the whole data room by words in file names, folder paths and summaries. You get full paths '
  + 'with summaries and never a document\'s text. Search in other words when a search finds nothing useful. Give '
  + '"page" for the next page.';
const READ_HELP = (width: number) => `Have up to ${width} documents attached to your next turn, by path or id, so that `
  + 'you can read them yourself. Name them as a listing or a search gave them.';
const ANSWER_HELP = 'Your answer for the items, once you have what you need: for each item its id exactly as listed '
  + 'and its result: "ok" when the documents you read satisfy it, "finding" when they show a problem or a difference, '
  + '"gap" when the data room has no document for it after you searched. An "ok" or a "finding" names its places in '
  + '"where". A "gap" says in "need" what is missing. An item you leave out is not answered.';

/** the reply keys of a check turn, and what a reply holds */
export const CHECK_KEYS = ['tool', 'items'];
export const CHECK_SHAPE = '{"tool": …} or {"items": [{"id": "…", "result": "ok" | "finding" | "gap", '
  + '"where": […]}]}';

/** the tools as JSON blocks in the reply: the system prompt of every turn */
export const inlineCheckTools = (width: number) => [
  `${ROLE} Each turn, reply with one JSON object and nothing else, one of these:`,
  '{"tool": "open_folder", "folder": "Finance/Facilities", "page": 1, "notes": "what you have learned so far"}',
  `  ${FOLDER_HELP}`,
  '{"tool": "find", "query": "a few words to search for", "page": 1, "notes": "…"}',
  `  ${FIND_HELP}`,
  '{"tool": "read", "docs": ["a path", "or an id"], "notes": "…"}',
  `  ${READ_HELP(width)}`,
  '{"items": [{"id": "the item\'s id", "result": "ok" | "finding" | "gap", "where": [{"doc": "its id", "page": 12, '
    + '"quote": "a few words from that page"}], "need": "what is missing"}]}',
  `  ${ANSWER_HELP} ${CITE_RULE}`,
  '"notes" carry what you have learned from one turn to the next: only your notes and the results listed below are '
    + 'kept.',
].join('\n');

/** the same tools, called natively */
export const CHECK_NATIVE = [
  `${ROLE} Each turn, call one tool: open_folder, find, read or answer.`,
  CITE_RULE,
  '"notes" carry what you have learned from one turn to the next.',
].join('\n');

const notes = { type: 'string', description: 'What you have learned so far, with document and page.' };
const text = (description: string) => ({ type: 'string', description });
const page = { type: 'integer', minimum: 1, description: 'Which page of the results: 1 if left out.' };
const place = {
  type: 'object',
  properties: {
    doc: text('The document\'s id.'), page: { type: 'integer' }, sheet: { type: 'string' }, cell: { type: 'string' },
    quote: text('A few words from that page.'),
  },
  required: ['doc'],
};
const answered = {
  type: 'object',
  properties: {
    id: text('The item\'s id, exactly as listed.'),
    result: { type: 'string', enum: ['ok', 'finding', 'gap'] },
    where: { type: 'array', items: place },
    need: text('For a gap: what is missing.'),
  },
  required: ['id', 'result'],
};

/** the tools as the service's own function tools */
export const checkToolSpecs = (width: number): ToolSpec[] => [
  {
    name: 'open_folder',
    description: FOLDER_HELP,
    parameters: { type: 'object', properties: { folder: text('The folder\'s path, as listed.'), page, notes } },
  },
  {
    name: 'find',
    description: FIND_HELP,
    parameters: {
      type: 'object', properties: { query: text('A few words to search for.'), page, notes }, required: ['query'],
    },
  },
  {
    name: 'read',
    description: READ_HELP(width),
    parameters: {
      type: 'object',
      properties: { docs: { type: 'array', items: { type: 'string' }, description: 'Paths or ids.' }, notes },
      required: ['docs'],
    },
  },
  {
    name: 'answer',
    description: ANSWER_HELP,
    parameters: {
      type: 'object', properties: { items: { type: 'array', items: answered } }, required: ['items'],
    },
  },
];

/** a document as a listing shows it: its path, what is said of it, and its draft family */
function lineOf(doc: DocLine, handle?: string): string {
  const said = doc.summary ?? doc.words?.join(' ');
  const newest = doc.family?.newest ? ', the newest' : `; the newest is ${doc.family?.newestPath}`;
  const family = doc.family ? ` [one of ${doc.family.drafts} drafts${newest}]` : '';
  const id = handle ? ` (id: ${handle})` : '';
  return `${doc.path}${id}${said ? ` — ${oneLine(said)}` : ''}${family}`;
}

const documents = (count: number) => `${count} ${noun(count, 'document')}`;
const pageNote = (shown: { page: number; pages: number }) => {
  if (shown.pages <= 1) return '';
  const more = shown.page < shown.pages ? ' Ask for the next page.' : '';
  return ` Page ${shown.page} of ${shown.pages}.${more}`;
};

/** handles for documents whose displayed path cannot identify them on its own (#1685) */
export function sharedPathHandles(run: AgentRun, tree: TreeKit): ReadonlyMap<string, string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  const paths = tree.records.map((doc) => {
    const path = run.kit.where(doc.rec, doc.dealId).toLowerCase();
    if (seen.has(path)) shared.add(path);
    seen.add(path);
    return { doc, path };
  });
  return new Map(paths.filter(({ path }) => shared.has(path)).map(({ doc }) => [doc.rec.docId, run.idOf(doc)]));
}

/** a folder view as the model reads it */
function folderText(view: FolderView, handles: ReadonlyMap<string, string>): string {
  const where = view.path ? quoted(view.path) : 'the data room\'s top level';
  const out = [`Folder ${where}.${pageNote(view.files.pages >= view.folders.pages ? view.files : view.folders)}`];
  if (view.folders.items.length) {
    out.push('Subfolders:', ...view.folders.items.map((f) => `  ${f.path} — ${documents(f.docs)}`));
  }
  if (view.files.items.length) {
    out.push('Files:', ...view.files.items.map((d) => `  ${lineOf(d, handles.get(d.docId))}`));
  }
  if (!view.folders.items.length && !view.files.items.length) out.push('Nothing is directly in it.');
  return out.join('\n');
}

/** the open_folder tool: what it found, for the next turn */
export function openFolderTool(
  run: AgentRun, tree: TreeKit, handles: ReadonlyMap<string, string>, path: string, pageAsked: number,
): string {
  const wanted = path.trim().replace(/[\\/]+$/, '');
  const key = `folder|${wanted}|${pageAsked}`;   // as written: openFolder finds a folder by its exact path
  if (run.searched.has(key)) {
    const which = wanted ? quoted(wanted) : 'the top level';
    return `You opened ${which} already: the listing is above. Open another folder, find, read a document, or answer.`;
  }
  run.searched.add(key);
  const shown = openFolder(tree.docs, wanted, pageAsked, run.pages.searchPage, run.pages.chars);
  const step = run.step({ kind: 'search', text: `Opened ${wanted ? quoted(wanted) : 'the top level'}` });
  const view = 'root' in shown ? shown.root : shown;
  Object.assign(step, { result: `${documents(view.files.total)} directly in it`, done: true });
  const listing = folderText(view, handles);
  if ('root' in shown) return declined(run, key, `No folder ${quoted(shown.notFound)}. ${listing}`);
  const pastTheEnd = pageAsked > 1 && !view.files.items.length && !view.folders.items.length;
  return pastTheEnd ? declined(run, key, listing) : listing;
}

/** a call to a folder or page that is not there: declined, and not kept as made, so asked again it is declined again */
function declined(run: AgentRun, key: string, text: string): string {
  run.searched.delete(key);
  return run.refuse(text);
}

/** the find tool: what it found, for the next turn; each search is kept in the run's trail */
export function findTool(
  run: AgentRun, tree: TreeKit, handles: ReadonlyMap<string, string>, query: string, pageAsked: number,
): string {
  const key = `find|${oneLine(query).toLowerCase()}|${pageAsked}`;
  if (run.searched.has(key)) {
    return `You searched for ${quoted(query)} already: the results are above. Ask for another page, search in other `
      + 'words, read a document, or answer.';
  }
  run.searched.add(key);
  const byId = new Map(tree.docs.map((d) => [d.docId, d]));
  const shown = findPage(tree.find(query), pageAsked, run.pages.width, run.kit.cleanDrafts);
  const closed = tree.closed(query);
  if (pageAsked === 1) run.finds.push({ q: oneLine(query), n: shown.total });
  for (const folder of closed) run.closed.add(folder);
  const onPage = pageAsked > 1 ? ` · page ${pageAsked}` : '';
  const step = run.step({ kind: 'search', text: `Searched for ${quoted(query)}${onPage}` });
  Object.assign(step, { result: `${documents(shown.total)} found`, done: true });
  const lineFor = (d: DealDoc) => lineOf(byId.get(d.rec.docId) ?? {
    docId: d.rec.docId, path: run.kit.where(d.rec, d.dealId),
  }, handles.get(d.rec.docId));
  const lines = shown.items.map((d) => `  ${lineFor(d)}`);
  const out = [`You searched for ${quoted(query)}: ${documents(shown.total)}.${pageNote(shown)}`, ...lines];
  if (!shown.total) out.push('No document answers to these words.');
  if (closed.length) out.push(`Folders you cannot open hold documents that answer to them: ${closed.join('; ')}.`);
  return pageAsked > 1 && !shown.items.length ? declined(run, key, out.join('\n')) : out.join('\n');
}
