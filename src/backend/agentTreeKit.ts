import type { ComparisonPairs } from './blacklines';
import type { FamilyDecision } from './families';
/**
 * A deal's documents as the check agent's tree tools see them (agentTree.ts): what this person may open, with each
 * document's summary and draft family. A document in a folder this person may not open is never listed or found, and a
 * blackline whose clean draft is in one goes with it; the closed folders a search matched are named, so that an item
 * left open by a search that could not look there is not called a gap. Nothing here asks a model.
 */
import type { DocRecord } from './documents';
import type { DealDoc } from './agentKit';
import type { LinkRead } from './familyLinks';
import { noun } from './agentPrompts';
import { fitCountedEntries } from './countedPresentation';
import { searchMemo } from './searchMemo';
import { familyPresencePart } from './presentSources';
import type { Family } from './families';
import { visibleFamily } from './familyClues';
import { withFamilies, type DocLine } from './agentTree';

interface TreeKitInput {
  dealId: string;
  records: DocRecord[];
  gone?: DocRecord[];
  links?: LinkRead[];
  decisions?: readonly FamilyDecision[];
  attachedRoom?: string;
  /** the documents out of reach because a folder they are in may not be opened, each with that folder */
  shut: Map<string, string>;
  /** each blackline's clean draft's id; false when it stands alone (blacklines.ts) */
  clean: ComparisonPairs;
  /** a document's path from the data room's own folder, name last */
  where(rec: DocRecord): string;
  describe?(docIds: string[]): void;
  /** the deal's own keyword ranking of the documents that answer to the words, best first, leaving out `not` */
  rank(not: Set<string>, query: string): DocRecord[];
}
export interface TreeKit {
  dealId: string;
  docs: DocLine[];
  docsById: ReadonlyMap<string, DocLine>;
  /** the documents this person may open: what a read may name */
  records: DealDoc[];
  /** The open and gone records whose clues may be listed, by document ID (#1805). */
  clueRecords: ReadonlyMap<string, DocRecord>;
  attachedRoom?: string;
  describeFamilies?(docIds: string[]): void;
  find(query: string): DealDoc[];
  /** the closed folders holding documents that answer to the query, named once each */
  closed(query: string): string[];
}

/** the ids a person cannot reach: documents in a closed folder, and blacklines whose clean draft is in one */
function hiddenIds(input: TreeKitInput): Set<string> {
  const hidden = new Set(input.shut.keys());
  for (const [id, clean] of input.clean) {
    if (clean === null || (typeof clean === 'string' && input.shut.has(clean))) hidden.add(id);
  }
  return hidden;
}

/** #1799: Listing one member queues the unread drafts of the same family. */
function familyDescriptions(docsById: ReadonlyMap<string, DocLine>, queue: (docIds: string[]) => void) {
  return (docIds: string[]) => {
    const shown = new Set(docIds.flatMap((docId) => docsById.get(docId)?.family?.details ?? []));
    if (shown.size) queue([...shown].flatMap((family) => family.drafts.map(({ docId }) => docId)));
  };
}

export function treeKit(input: TreeKitInput, search = searchMemo()): TreeKit {
  const hidden = hiddenIds(input);
  const open = input.records.filter((r) => !hidden.has(r.docId));
  const listed = open.map((r) => ({
    docId: r.docId,
    path: input.where(r),
    ...(r.summary !== undefined ? { summary: r.summary } : {}),
    ...(r.words ? { words: r.words } : {}),
  }));
  const { dealId, records, links = [], gone = [] } = input;
  const { families, problems } = search.groupedFamilies(dealId, records, links, gone, undefined, input.decisions);
  const visible = families.map((family) => visibleFamily(family, hidden))
    .filter((family) => family.drafts.length > 1 && family.drafts.some((draft) => !draft.gone));
  const everythingOpen = new Set(open.map((r) => r.docId));
  const docs = withFamilies(listed, visible, problems);
  const docsById = new Map(docs.map((doc) => [doc.docId, doc]));
  return {
    dealId: input.dealId,
    docs,
    docsById,
    clueRecords: new Map([...open, ...(input.gone ?? []).filter((rec) => !hidden.has(rec.docId))]
      .map((rec) => [rec.docId, rec])),
    attachedRoom: input.attachedRoom,
    ...(input.describe ? { describeFamilies: familyDescriptions(docsById, input.describe) } : {}),
    records: open.map((rec) => ({ dealId: input.dealId, rec })),
    find: (query) => input.rank(hidden, query).map((rec) => ({ dealId: input.dealId, rec })),
    closed: (query) => {
      if (!input.shut.size) return [];
      const matched = input.rank(everythingOpen, query).map((r) => input.shut.get(r.docId));
      return [...new Set(matched.filter((folder): folder is string => !!folder))];
    },
  };
}

type FamilyRef = { dealId: string; rec: { docId: string } };

/** A repeated reference is one candidate even when the family's block does not fit. */
function familyCandidates(
  docs: Iterable<FamilyRef>, treeFor: (dealId: string) => TreeKit | undefined, idOf: (doc: FamilyRef) => string,
) {
  const seen = new Set<Family>();
  const candidates = [];
  for (const { dealId, rec } of docs) {
    const tree = treeFor(dealId);
    const family = tree?.docsById.get(rec.docId)?.family?.details;
    if (!tree || !family || seen.has(family)) continue;
    seen.add(family);
    const handle = (docId: string) => idOf({ dealId, rec: { docId } });
    const prepared = familyPresencePart(dealId, family, tree.clueRecords, handle, tree.attachedRoom);
    candidates.push({ prepared, block: `\n${prepared.part.text}`, family, tree, handle });
  }
  return candidates;
}

export function fittedFamilyBlocks(
  docs: Iterable<FamilyRef>, room: number,
  treeFor: (dealId: string) => TreeKit | undefined, idOf: (doc: FamilyRef) => string,
) {
  const candidates = familyCandidates(docs, treeFor, idOf);
  const { shown, omitted } = fitCountedEntries(candidates, room, ({ block }) => block.length,
    (count) => `\n${count} more ${noun(count, 'family', 'families')} not shown.`);
  return { shown, text: shown.map(({ block }) => block).join('') + omitted };
}
