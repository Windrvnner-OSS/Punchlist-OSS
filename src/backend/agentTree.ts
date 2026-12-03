/**
 * The check agent's view of a deal's documents as a tree (docs/decisions.md, the check loop): a folder opened
 * shows only its direct contents, each subfolder with the count of documents under it and each file with its
 * summary, a page at a time, so that no whole tree is handed to the model. Nothing here asks a model or reads a name for meaning: a draft
 * family is whatever `families()` (families.ts) found.
 */
import type { Family } from './families';
import { pageOfList, type Page } from '../domain/page';

/** a document as the tree shows it: its path from the data room's own folder (name last), and what is known of it */
export interface TreeDoc {
  docId: string;
  path: string;
  summary?: string;
  /** its most-used words: shown when there is no summary yet (the search shows them too) */
  words?: string[];
}
/** a document line, with its draft family when `families()` groups it */
export type DocLine = TreeDoc & { family?: { drafts: number; newest: boolean; newestPath: string; newestId: string } };
export type FolderEntry = { name: string; path: string; docs: number };
export type FolderView = { path: string; folders: Page<FolderEntry>; files: Page<DocLine> };
/** a path that is no folder: the data room's top-level listing instead, never a guess at what was meant */
export type NotAFolder = { notFound: string; root: FolderView };

const SEPARATOR = '/';
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf(SEPARATOR)));

/** the documents under every folder at any depth, counted in one pass over the paths */
export function countUnder(paths: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const path of paths) {
    for (let at = parentOf(path); at; at = parentOf(at)) counts.set(at, (counts.get(at) ?? 0) + 1);
  }
  return counts;
}

/** each document with its draft family, from the families `families()` found (the newest draft is marked) */
export function withFamilies(docs: TreeDoc[], found: Family[]): DocLine[] {
  const pathOf = new Map(docs.map((d) => [d.docId, d.path]));
  const familyOf = new Map<string, Family>();
  for (const family of found) for (const draft of family.drafts) familyOf.set(draft.docId, family);
  return docs.map((doc) => {
    const family = familyOf.get(doc.docId);
    const newest = family?.drafts[0].docId;
    if (!family || !newest) return doc;
    const note = {
      drafts: family.drafts.length, newest: newest === doc.docId,
      newestPath: pathOf.get(newest) ?? '', newestId: newest,
    };
    return { ...doc, family: note };
  });
}

/** a line's size in a page's character budget: its path and what is said of it */
const lineSize = (doc: DocLine) => `${doc.path} ${doc.summary ?? doc.words?.join(' ') ?? ''}`;

/** the direct contents of the folder at `path` ('' is the data room's top level), a page at a time */
function listFolder(
  docs: DocLine[], counts: Map<string, number>, path: string, page: number, size: number, chars: number,
): FolderView {
  const prefix = path ? `${path}${SEPARATOR}` : '';
  const folders = new Map<string, FolderEntry>();
  const files: DocLine[] = [];
  for (const doc of docs) {
    if (!doc.path.startsWith(prefix)) continue;
    const rest = doc.path.slice(prefix.length);
    const slash = rest.indexOf(SEPARATOR);
    if (slash < 0) {
      files.push(doc);
      continue;
    }
    const name = rest.slice(0, slash);
    folders.set(name, { name, path: `${prefix}${name}`, docs: counts.get(`${prefix}${name}`) ?? 0 });
  }
  files.sort((a, b) => byName(a.path, b.path));
  const sortedFolders = [...folders.values()].sort((a, b) => byName(a.name, b.name));
  return {
    path,
    folders: pageOfList(sortedFolders, page, size, chars, (f) => `${f.path} ${f.docs}`),
    files: pageOfList(files, page, size, chars, lineSize),
  };
}

/**
 * Open the folder at `path`, exactly as a listing gave it. A path that is no folder of the deal gives the data room's
 * top-level listing, so that the agent finds its way from there.
 */
export function openFolder(
  docs: DocLine[], path: string, page: number, size: number, chars: number,
): FolderView | NotAFolder {
  const counts = countUnder(docs.map((d) => d.path));
  if (path && !counts.has(path)) return { notFound: path, root: listFolder(docs, counts, '', 1, size, chars) };
  return listFolder(docs, counts, path, page, size, chars);
}
