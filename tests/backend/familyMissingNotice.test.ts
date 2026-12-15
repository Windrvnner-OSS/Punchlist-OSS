import { expect, it } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import { familyBlock, familyDraftRefs, familyListing } from '../../src/backend/familyClues';
import type { LinkRead } from '../../src/backend/familyLinks';
import { families, type Draft, type Family } from '../../src/backend/families';
import { revisions } from './comparisonFixture';

function draft(docId: string, name: string, gone = false): Draft {
  return { docId, name, path: name, gone };
}

const older = draft('older', 'Terms v1.pdf');
const newer = draft('newer', 'Terms v2.pdf');
const sibling = draft('sibling', 'Terms v2.docx');
const missingNewer = { ...newer, gone: true };
const fallback = '"Terms v2.pdf" is no longer in the room; "Terms v1.pdf" is now current.';

function records(groups: readonly Family[]): Map<string, DocRecord> {
  return new Map(groups.flatMap(({ drafts }) => drafts.map(({ docId, name }) => [
    docId, { docId, name, rel: name, folder: 'Room', hash: docId, size: 1 },
  ])));
}

const view = { closed: new Map<string, string>(), room: 'Attachments', placeOf: () => undefined };

function notices(family: Family) {
  const byId = records([family]);
  const pick = (drafts: readonly { docId: string; notice?: string }[]) =>
    drafts.flatMap(({ docId, notice }) => notice === undefined ? [] : [{ docId, notice }]);
  const result = pick(familyListing([family], byId, view)[0].drafts);
  expect(pick(familyDraftRefs(family, byId, view))).toEqual(result);
  return result;
}

function linked(drafts: readonly Draft[], decision?: ReturnType<typeof revisions>): Family {
  const links: LinkRead[] = drafts.map(({ docId }) => ({
    inConflict: false,
    link: {
      id: docId, rev: 1, dealId: 'deal', docId, mode: 'linked', family: 'terms',
      current: docId === newer.docId, createdAt: '', updatedAt: '',
    },
  }));
  return families(drafts, links, decision ? [decision] : undefined)[0];
}

function withRenditions() {
  const decision = { ...revisions('older', 'newer'), latestVersionId: 'newer' };
  return {
    ...decision, versions: [decision.versions[0], { ...decision.versions[1], renditions: ['sibling', 'newer'] }],
  };
}

it('names the missing newest draft and its replacement in both views and the model text', () => {
  const [family] = families([older, missingNewer], [], [{ ...revisions('older', 'newer'), latestVersionId: 'newer' }]);
  expect(notices(family)).toEqual([{ docId: 'newer', notice: fallback }]);
  // the model text keeps its earlier wording; only the trigger is shared with the notice
  expect(familyBlock(family, records([family]), (id) => id))
    .toContain('Current version is the next newest by evidence; the newest draft is no longer in the room.');
});

it('does not signal deletion when a roster change leaves the saved latest live without backing', () => {
  const decision = {
    ...revisions('older', 'newer', 'removed'), latestVersionId: 'newer', order: [['newer', 'older']],
  } as const;
  const [family] = families([older, newer], [], [decision]);
  expect(family.missingLatestVersionId).toBe('newer');
  expect(notices(family)).toEqual([]);
  expect(familyBlock(family, records([family]), (id) => id)).not.toContain('no longer in the room');
});

it.each([false, true])('names the missing linked choice with no current draft (stored versions: %s)', (stored) => {
  const third = draft('third', 'Another draft.pdf');
  const family = linked([older, missingNewer, third], stored ? revisions('older', 'newer', 'third') : undefined);
  const notice = '"Terms v2.pdf" is no longer in the room; no draft is current.';
  expect(notices(family)).toEqual([{ docId: 'newer', notice }]);
});

it('names only the gone rendition, not a lost current, if a sibling rendition of a linked version is live', () => {
  const gone = [{ docId: 'sibling', notice: '"Terms v2.pdf" is no longer in the room.' }];
  expect(notices(linked([older, missingNewer, sibling], withRenditions()))).toEqual(gone);
});

it('names only the gone rendition, not a lost current, if a sibling rendition of the newest is live', () => {
  const [family] = families([older, missingNewer, sibling], [], [withRenditions()]);
  expect(notices(family)).toEqual([{ docId: 'sibling', notice: '"Terms v2.pdf" is no longer in the room.' }]);
});

it('puts one notice on the first rendition and names every gone rendition when the newest version is gone', () => {
  const [family] = families([older, missingNewer, { ...sibling, gone: true }], [], [withRenditions()]);
  const notice = '"Terms v2.docx" is no longer in the room; "Terms v1.pdf" is now current.'
    + ' "Terms v2.pdf" is no longer in the room.';
  expect(notices(family)).toEqual([{ docId: 'sibling', notice }]);
});

it('has no notice when all drafts are live', () => {
  const [family] = families([older, newer], [], [{ ...revisions('older', 'newer'), latestVersionId: 'newer' }]);
  expect(notices(family)).toEqual([]);
});

it('keeps quotes and control characters in draft names verbatim', () => {
  const name = 'Terms "final"\n\t.pdf';
  const family = linked([older, { ...missingNewer, path: name, name }]);
  const notice = '"Terms "final"\n\t.pdf" is no longer in the room; "Terms v1.pdf" is now current.';
  expect(notices(family)).toEqual([{ docId: 'newer', notice }]);
});

it('lists exactly 120 notices across 2,000 families with 120 missing newest drafts', () => {
  const pairs = Array.from({ length: 2000 }, (_, index) => [
    draft(`older-${index}`, `Terms ${index} v1.pdf`),
    draft(`newer-${index}`, `Terms ${index} v2.pdf`, index < 120),
  ]);
  const decisions = pairs.map(([older, newer]) => ({
    ...revisions(older.docId, newer.docId), latestVersionId: newer.docId,
  }));
  const groups = families(pairs.flat(), [], decisions);
  const listed = familyListing(groups, records(groups), view);
  expect(listed).toHaveLength(2000);
  expect(listed.flatMap(({ drafts }) => drafts.filter(({ notice }) => notice !== undefined))).toHaveLength(120);
});

it('still says so when the newest is gone and the saved order names no replacement', () => {
  const { order: _unordered, ...unordered } = { ...revisions('older', 'middle', 'newer'), latestVersionId: 'newer' };
  const middle = draft('middle', 'Terms v1b.pdf');
  const [family] = families([older, middle, missingNewer], [], [unordered]);
  expect(family.drafts.some(({ current }) => current)).toBe(false);
  const notice = '"Terms v2.pdf" is no longer in the room; no draft is current.';
  expect(notices(family)).toEqual([{ docId: 'newer', notice }]);
});

it('puts a chosen link notice on the chosen rendition when it is the second of a gone version', () => {
  const both = { ...sibling, gone: true };
  const family = linked([older, missingNewer, both], withRenditions());
  const chosen = notices(family);
  expect(chosen).toHaveLength(1);
  expect(chosen[0].notice).toContain('"Terms v2.pdf"');
  expect(family.drafts.find(({ docId }) => docId === chosen[0].docId)?.name).toBe('Terms v2.pdf');
});

it('also warns about an older draft that is gone while the newest is live', () => {
  const goneOlder = { ...older, gone: true };
  const [family] = families([goneOlder, newer], [], [{ ...revisions('older', 'newer'), latestVersionId: 'newer' }]);
  expect(notices(family)).toEqual([{ docId: 'older', notice: '"Terms v1.pdf" is no longer in the room.' }]);
});

it('warns about every gone draft, naming the replacement only on the missing newest', () => {
  const middle = draft('middle', 'Terms v1b.pdf', true);
  const decision = { ...revisions('older', 'middle', 'newer'), latestVersionId: 'newer' };
  const [family] = families([older, middle, missingNewer], [], [decision]);
  expect(notices(family)).toEqual([
    { docId: 'middle', notice: '"Terms v1b.pdf" is no longer in the room.' },
    { docId: 'newer', notice: '"Terms v2.pdf" is no longer in the room; "Terms v1.pdf" is now current.' },
  ]);
});

it('warns about a gone rendition even when a live rendition keeps its version', () => {
  const goneSibling = { ...sibling, gone: true };
  const [family] = families([older, newer, goneSibling], [], [withRenditions()]);
  expect(notices(family)).toEqual([{ docId: 'newer', notice: '"Terms v2.docx" is no longer in the room.' }]);
});
