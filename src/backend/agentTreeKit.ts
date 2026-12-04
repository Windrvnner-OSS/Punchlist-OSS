/**
 * A deal's documents as the check agent's tree tools see them (agentTree.ts): what this person may open, with each
 * document's summary and draft family. A document in a folder this person may not open is never listed or found, and a
 * blackline whose clean draft is in one goes with it; the closed folders a search matched are named, so that an item
 * left open by a search that could not look there is not called a gap. Nothing here asks a model.
 */
import type { DocRecord } from './documents';
import type { DealDoc } from './agentKit';
import { roomPath } from './roomPath';
import { automaticFamilies, type Family } from './families';
import { applyFamilyLinks, type LinkRead } from './familyLinks';
import { visibleFamily } from './familyClues';
import { withFamilies, type DocLine } from './agentTree';

export interface TreeKitInput {
  dealId: string;
  records: DocRecord[];
  gone?: DocRecord[];
  links?: LinkRead[];
  /** the documents out of reach because a folder they are in may not be opened, each with that folder */
  shut: Map<string, string>;
  /** each blackline's clean draft's id; null when that is unclear, false when it stands alone (blacklines.ts) */
  clean: Map<string, string | null | false>;
  /** a document's path from the data room's own folder, name last */
  where(rec: DocRecord): string;
  describe?(docIds: string[]): void;
  /** the deal's own keyword ranking of the documents that answer to the words, best first, leaving out `not` */
  rank(not: Set<string>, query: string): DocRecord[];
}
export interface TreeKit {
  dealId: string;
  docs: DocLine[];
  /** the documents this person may open: what a read may name */
  records: DealDoc[];
  describeFamilies?(docIds: string[]): void;
  find(query: string): DealDoc[];
  /** the closed folders holding documents that answer to the query, named once each */
  closed(query: string): string[];
}

/** the ids a person cannot reach: documents in a closed folder, and blacklines whose clean draft is in one */
function hiddenIds(input: TreeKitInput): Set<string> {
  const hidden = new Set(input.shut.keys());
  for (const [id, clean] of input.clean) if (typeof clean === 'string' && input.shut.has(clean)) hidden.add(id);
  return hidden;
}

/** #1799: Listing one member queues the unread drafts of the same family. */
function familyDescriptions(found: Family[], queue: (docIds: string[]) => void) {
  const byId = new Map(found.flatMap((family) => family.drafts.map(({ docId }) => [docId, family] as const)));
  return (docIds: string[]) => {
    const shown = new Set(docIds.flatMap((docId) => byId.get(docId) ?? []));
    if (shown.size) queue([...shown].flatMap((family) => family.drafts.map(({ docId }) => docId)));
  };
}

export function treeKit(input: TreeKitInput): TreeKit {
  const hidden = hiddenIds(input);
  const open = input.records.filter((r) => !hidden.has(r.docId));
  const listed = open.map((r) => ({
    docId: r.docId,
    path: input.where(r),
    ...(r.summary !== undefined ? { summary: r.summary } : {}),
    ...(r.words ? { words: r.words } : {}),
  }));
  const drafts = [
    ...input.records.map((rec) => ({ docId: rec.docId, path: roomPath(rec) })),
    ...(input.gone ?? []).map((rec) => ({ docId: rec.docId, path: roomPath(rec), gone: true })),
  ];
  const { families, problems } = applyFamilyLinks(automaticFamilies(drafts), drafts, input.links ?? []);
  const visible = families.map((family) => visibleFamily(family, hidden))
    .filter((family) => family.drafts.length > 1 && family.drafts.some((draft) => !draft.gone));
  const everythingOpen = new Set(open.map((r) => r.docId));
  return {
    dealId: input.dealId,
    docs: withFamilies(listed, visible, problems),
    ...(input.describe ? { describeFamilies: familyDescriptions(visible, input.describe) } : {}),
    records: open.map((rec) => ({ dealId: input.dealId, rec })),
    find: (query) => input.rank(hidden, query).map((rec) => ({ dealId: input.dealId, rec })),
    closed: (query) => {
      const matched = input.rank(everythingOpen, query).map((r) => input.shut.get(r.docId));
      return [...new Set(matched.filter((folder): folder is string => !!folder))];
    },
  };
}
