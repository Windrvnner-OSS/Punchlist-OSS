import type { FamilyLink } from '../domain/familyLink';
import type { FamilyLinkProblem } from '../ports';
import {
  automaticFamilies, familyDraft, familyName, type Draft, type Family,
  type FamilyDecision, type FamilyDraft, type FamilyVersion,
} from './families';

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
  const version = family.versions?.find(({ renditions }) => renditions.includes(selectedDocId));
  const selected = family.drafts.find(({ docId }) => docId === selectedDocId);
  const drafts = family.drafts.map((draft) => ({
    ...draft, current: !draft.gone && !selected?.gone
      && (version?.renditions.includes(draft.docId) ?? draft.docId === selectedDocId),
  }));
  return {
    ...family, name: selected?.gone ? familyName(drafts) : selected?.name ?? familyName(drafts),
    drafts, selectedDocId, chosen: !selected?.gone,
    latestVersionId: selected?.gone ? undefined : version?.id,
    lastCompleteVersionId: version?.completeness === 'complete' ? version.id : family.lastCompleteVersionId,
  };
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
  links: ReadonlyMap<string, FamilyLink>, problems: LinkProblem[], decisions?: readonly FamilyDecision[],
): Family[] {
  const groups = new Map<string, FamilyDraft[]>();
  for (const doc of docs) {
    const link = links.get(doc.docId);
    if (link?.mode !== 'linked' || link.family === null) continue;
    const drafts = groups.get(link.family) ?? [];
    drafts.push(familyDraft(doc));
    groups.set(link.family, drafts);
  }
  const storedVersions = decisions && new Map(decisions.flatMap(({ versions }) =>
    versions.flatMap((version) => version.renditions.map((id) => [id, version] as const))));
  const families: Family[] = [];
  for (const [key, drafts] of groups) {
    const selected = selectedDrafts(drafts, links, 'linked');
    if (competingSelections(selected, problems) || !isFamily(drafts)) continue;
    const family = { key, name: familyName(drafts), drafts, linked: true, chosen: false, selectedDocId: null,
      versions: storedVersions && linkedVersions(drafts, storedVersions) };
    families.push(chooseCurrent(family, selected[0] ?? null));
  }
  return families;
}

function linkedVersions(drafts: readonly FamilyDraft[], stored: ReadonlyMap<string, FamilyVersion>): FamilyVersion[] {
  const versions = new Map<string, FamilyVersion>();
  for (const { docId } of drafts) {
    const previous = stored.get(docId);
    const id = previous?.id ?? docId;
    const renditions = [...(versions.get(id)?.renditions ?? []), docId];
    versions.set(id, {
      id, renditions, completeness: previous?.completeness ?? 'complete', backing: previous?.backing,
    });
  }
  return [...versions.values()];
}

// A stable order for paging: name, then the smallest document id when names tie. It orders families, not drafts.
function byNameThenSmallestDocId(a: Family, b: Family): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return smallestDocId(a) < smallestDocId(b) ? -1 : 1;
}

function smallestDocId(family: Family): string {
  return family.drafts.map(({ docId }) => docId).reduce((low, id) => (id < low ? id : low));
}

export function applyFamilyLinks(
  docs: readonly Draft[], reads: readonly LinkRead[], decisions?: readonly FamilyDecision[],
) {
  const problems: LinkProblem[] = [];
  const links = usableLinks(reads, problems);
  const linked = linkedFamilies(docs, links, problems, decisions);
  const moved = new Set(linked.flatMap(({ drafts }) => drafts.map(({ docId }) => docId)));
  // #1801: Remove both directions of each incident edge before grouping the remaining drafts.
  const remaining = docs.filter(({ docId }) => !moved.has(docId) && links.get(docId)?.mode !== 'alone');
  const automatic = automaticFamilies(remaining, decisions).map((family) => {
    const selected = selectedDrafts(family.drafts, links, 'auto');
    const conflict = competingSelections(selected, problems)
      || family.drafts.some(({ docId }) => problems.some((problem) =>
        problem.docId === docId && problem.reason === 'severalCurrent'));
    if (!conflict) return chooseCurrent(family, selected[0] ?? null);
    return {
      ...family, latestVersionId: undefined, name: familyName(family.drafts),
      drafts: family.drafts.map((draft) => ({ ...draft, current: false })),
    };
  });
  const families = [...automatic, ...linked].sort(byNameThenSmallestDocId);
  return { families, problems };
}
