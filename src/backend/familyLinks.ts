import type { FamilyLink } from '../domain/familyLink';
import type { FamilyLinkProblem } from '../ports';
import { automaticFamilies, type Draft, type Family, familyDraft, type FamilyDraft, familyName } from './families';

export interface LinkRead { link: FamilyLink; inConflict: boolean }
export type LinkProblem = FamilyLinkProblem;

function usableLinks(reads: readonly LinkRead[], problems: LinkProblem[]): Map<string, FamilyLink> {
  const links = new Map<string, FamilyLink>();
  for (const { link, inConflict } of reads) {
    if (inConflict) problems.push({ docId: link.docId, reason: 'conflict' });
    else links.set(link.docId, link);
  }
  return links;
}

/** #1801: Keep a missing draft in a family while at least one other draft is live. */
function isFamily(drafts: readonly FamilyDraft[]): boolean {
  return drafts.length >= 2 && drafts.some(({ gone }) => !gone);
}

/** #1801: Keep the selection when a draft is gone, and mark only a live selection as current. */
function chooseCurrent(family: Family, selectedDocId: string | null): Family {
  if (selectedDocId === null) return family;
  const drafts = family.drafts.map((draft) => ({
    ...draft, current: draft.docId === selectedDocId && !draft.gone,
  }));
  return { ...family, name: familyName(drafts), drafts, selectedDocId, chosen: drafts.some(({ current }) => current) };
}

function selectedDrafts(
  drafts: readonly FamilyDraft[], links: ReadonlyMap<string, FamilyLink>, mode: FamilyLink['mode'],
): string[] {
  return drafts.filter(({ docId }) => {
    const link = links.get(docId);
    return link?.mode === mode && link.current;
  }).map(({ docId }) => docId);
}

/** #1801: More than one current makes the competing records unusable. */
function competingSelections(selected: string[], problems: LinkProblem[]): boolean {
  if (selected.length < 2) return false;
  for (const docId of selected) problems.push({ docId, reason: 'severalCurrent' });
  return true;
}

/** #1801: Valid explicit families take their members from the automatic groups. */
function linkedFamilies(
  docs: readonly Draft[],
  links: ReadonlyMap<string, FamilyLink>, problems: LinkProblem[],
): Family[] {
  const groups = new Map<string, FamilyDraft[]>();
  for (const doc of docs) {
    const link = links.get(doc.docId);
    if (link?.mode !== 'linked' || link.family === null) continue;
    const drafts = groups.get(link.family) ?? [];
    drafts.push(familyDraft(doc));
    groups.set(link.family, drafts);
  }
  const families: Family[] = [];
  for (const [key, drafts] of groups) {
    const selected = selectedDrafts(drafts, links, 'linked');
    if (competingSelections(selected, problems) || !isFamily(drafts)) continue;
    const family = { key, name: familyName(drafts), drafts, linked: true, chosen: false, selectedDocId: null };
    families.push(chooseCurrent(family, selected[0] ?? null));
  }
  return families;
}

// A stable order for paging: name, then the smallest document id when names tie. It orders families, not drafts.
function byNameThenSmallestDocId(a: Family, b: Family): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return smallestDocId(a) < smallestDocId(b) ? -1 : 1;
}

function smallestDocId(family: Family): string {
  return family.drafts.map(({ docId }) => docId).reduce((low, id) => (id < low ? id : low));
}

export function applyFamilyLinks(docs: readonly Draft[], reads: readonly LinkRead[]) {
  const problems: LinkProblem[] = [];
  const links = usableLinks(reads, problems);
  const linked = linkedFamilies(docs, links, problems);
  const moved = new Set(linked.flatMap(({ drafts }) => drafts.map(({ docId }) => docId)));
  // #1801: Remove both directions of each incident edge before grouping the remaining drafts.
  const remaining = docs.filter(({ docId }) => !moved.has(docId) && links.get(docId)?.mode !== 'alone');
  const automatic = automaticFamilies(remaining).map((family) => {
    const selected = selectedDrafts(family.drafts, links, 'auto');
    return chooseCurrent(family, competingSelections(selected, problems) ? null : selected[0] ?? null);
  });
  const families = [...automatic, ...linked].sort(byNameThenSmallestDocId);
  return { families, problems };
}
