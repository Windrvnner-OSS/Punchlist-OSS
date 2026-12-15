// @vitest-environment node
import { revisions } from './comparisonFixture';
import { expect, it } from 'vitest';
import { familyBlock } from '../../src/backend/familyClues';
import { families, type Draft } from '../../src/backend/families';
import { applyFamilyLinks, type LinkRead } from '../../src/backend/familyLinks';
import { familyLinkId, type FamilyLink } from '../../src/domain/familyLink';

const dealId = 'd_00000000000000000000000000';
const at = '2026-01-01T00:00:00.000Z';
const agreement = {
  docId: 'a', path: 'Legal/2026-01-01/SPA.pdf',
};
const revision = { docId: 'b', path: 'Legal/2026-02-01/SPA.pdf' };
const arrival = {
  docId: 'c', path: 'Legal/2026-03-01/SPA.pdf',
};
const attachment = { docId: 'x', path: 'Other/Redraft.pdf' };

function read(docId: string, mode: FamilyLink['mode'], family: string | null = null, current = false) {
  const link: FamilyLink = { id: familyLinkId(dealId, docId), rev: 1, createdAt: at, updatedAt: at,
    dealId, docId, mode, family, current };
  return { link, inConflict: false };
}

const roomDocs = Array.from({ length: 2000 }, (_, index) => ({
  docId: `d${index}`,
  path: index < 240
    ? `Finance/2026-0${index % 2 + 1}-01/Agreement ${Math.floor(index / 2)}.pdf`
    : `Other/Document ${index}.pdf`,
}));
const roomDecisions = Array.from({ length: 120 }, (_, index) => revisions(`d${index * 2}`, `d${index * 2 + 1}`));
const decisions = [...roomDecisions, revisions('a', 'b', 'c', 'prior', 'replacement')];
const roomLinks = Array.from({ length: 150 }, (_, index) =>
  read(`d${index + 240}`, 'linked', `link-${Math.floor(index / 2)}`, index % 2 === 0));

function targetFamilies(docs: Draft[], links: LinkRead[] = []) {
  const targets = new Set(docs.map(({ docId }) => docId));
  return families([...roomDocs, ...docs], [...roomLinks, ...links], decisions)
    .filter(({ drafts }) => drafts.some(({ docId }) => targets.has(docId)));
}

function roomProblems(docs: Draft[], links: LinkRead[]) {
  const all = [...roomDocs, ...docs];
  return applyFamilyLinks(all, [...roomLinks, ...links], decisions).problems;
}

it('removes an alone document and dissolves a family of one', () => {
  expect(targetFamilies([agreement, revision], [read('a', 'alone')])).toEqual([]);
});

it('removes an alone document while the other two drafts stay grouped', () => {
  const [family] = targetFamilies([agreement, revision, arrival], [read('a', 'alone')]);
  expect(family.drafts.map(({ docId }) => docId).sort()).toEqual(['b', 'c']);
});

it('moves a linked document out of its automatic family', () => {
  const links = [read('a', 'linked', 'x'), read('x', 'linked', 'x')];
  const grouped = targetFamilies([agreement, revision, attachment], links);
  expect(grouped).toHaveLength(1);
  expect(grouped[0]).toMatchObject({ name: 'SPA.pdf / Redraft.pdf', linked: true, chosen: false });
  expect(grouped[0].drafts.map(({ docId }) => docId).sort()).toEqual(['a', 'x']);
});

it('marks the chosen current', () => {
  const links = [read('a', 'linked', 'x'), read('x', 'linked', 'x', true)];
  const [family] = targetFamilies([agreement, attachment], links);
  expect(family).toMatchObject({ name: 'Redraft.pdf', linked: true, chosen: true,
    drafts: expect.arrayContaining([
      expect.objectContaining({ docId: 'a', current: false }),
      expect.objectContaining({ docId: 'x', current: true }),
    ]) });
});

it('lets a proposed draft join an auto family whose current was chosen', () => {
  const [family] = targetFamilies([agreement, revision, arrival], [read('a', 'auto', null, true)]);
  expect(family).toMatchObject({ name: 'SPA.pdf', linked: false, chosen: true, drafts: expect.arrayContaining([
    expect.objectContaining({ docId: 'a', current: true }),
    expect.objectContaining({ docId: 'b', current: false }),
    expect.objectContaining({ docId: 'c', current: false }),
  ]) });
});

it('ignores a link in conflict and reports it', () => {
  const links = [{ ...read('a', 'alone'), inConflict: true }];
  const docs = [agreement, revision];
  const [family] = targetFamilies(docs, links);
  expect(family.drafts.map(({ docId }) => docId).sort()).toEqual(['a', 'b']);
  expect(roomProblems(docs, links)).toEqual([{ docId: 'a', reason: 'conflict' }]);
});

it.each(['auto', 'linked'] as const)('ignores a %s family with two current members', (mode) => {
  const key = mode === 'linked' ? 'a' : null;
  const links = [read('a', mode, key, true), read('b', mode, key, true)];
  const docs = [agreement, revision];
  const [family] = targetFamilies(docs, links);
  expect(family).toMatchObject({ linked: false, chosen: false });
  expect(family.drafts.filter(({ current }) => current)).toEqual([]);
  expect(roomProblems(docs, links)).toEqual([
    { docId: 'a', reason: 'severalCurrent' },
    { docId: 'b', reason: 'severalCurrent' },
  ]);
});

it('uses the automatic current until the missing chosen draft returns', () => {
  const links = [read('a', 'auto', null, true)];
  const gone = [{ ...agreement, gone: true }, revision, arrival];
  const decision = { ...revisions('a', 'b', 'c'), latestVersionId: 'c', order: [['a', 'b'], ['b', 'c']] } as const;
  const { families: [family], problems } = applyFamilyLinks(gone, links, [decision]);
  expect(family.drafts).toContainEqual({
    docId: 'a', path: agreement.path, name: 'SPA.pdf', folder: 'Legal/2026-01-01',
    date: null, gone: true, current: false,
  });
  expect(family).toMatchObject({ selectedDocId: 'a', chosen: false, latestVersionId: 'c' });
  expect(family.drafts.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['c']);
  expect(familyBlock(family, new Map(), (id) => id)).toContain(
    'the current draft SPA.pdf is no longer in the room; the most recent remaining draft is current',
  );
  const [restored] = families([agreement, revision, arrival], links, [decision]);
  expect(restored).toMatchObject({ chosen: true, latestVersionId: 'a', selectedDocId: 'a' });
  expect(restored.drafts.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['a']);
  expect(problems).toEqual([]);
});

it('keeps a linked family with one live draft and one gone draft', () => {
  const links = [read('a', 'linked', 'x'), read('x', 'linked', 'x', true)];
  const [family] = targetFamilies([agreement, { ...attachment, gone: true }], links);
  expect(family).toMatchObject({ name: 'SPA.pdf', linked: true, chosen: false, selectedDocId: 'x' });
  expect(family.drafts.filter(({ gone }) => gone).map(({ docId }) => docId)).toEqual(['x']);
  expect(family.drafts.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['a']);
  const [restored] = targetFamilies([agreement, attachment], links);
  expect(restored).toMatchObject({ name: 'Redraft.pdf', linked: true, chosen: true });
  expect(restored.drafts.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['x']);
});

it('keeps the gone versions when a related family gets a replacement at the same path', () => {
  const prior = { ...agreement, docId: 'prior', gone: true };
  const replacement = { ...agreement, docId: 'replacement' };
  const docs = [{ ...agreement, gone: true }, prior, replacement, revision];
  const links = [read('a', 'auto', null, true)];
  const grouped = targetFamilies(docs, links);
  expect(grouped).toHaveLength(1);
  const [family] = grouped;
  expect(family).toMatchObject({ chosen: false, selectedDocId: 'a' });
  expect(family.drafts.map(({ docId }) => docId).sort()).toEqual(['a', 'b', 'prior', 'replacement']);
  expect(family.drafts.filter(({ gone }) => gone).map(({ docId }) => docId).sort()).toEqual(['a', 'prior']);
  expect(family.drafts.some(({ current }) => current)).toBe(false);
});

it('does not group files at the exact same path without a decision', () => {
  const other = { ...revision, docId: 'other' };
  const [family] = targetFamilies([agreement, other, revision]);
  expect(family.drafts.map(({ docId }) => docId).sort()).toEqual(['a', 'b']);
});

it('returns a document from a dissolved linked family to its automatic family', () => {
  const [family] = targetFamilies([agreement, revision], [read('a', 'linked', 'x')]);
  expect(family).toMatchObject({ name: 'SPA.pdf', linked: false, chosen: false });
  expect(family.drafts.map(({ docId }) => docId).sort()).toEqual(['a', 'b']);
});

it('dissolves an automatic family when all its drafts are gone', () => {
  expect(targetFamilies([{ ...agreement, gone: true }, { ...revision, gone: true }])).toEqual([]);
});

it('groups 2,000 documents, 120 automatic families and 150 links in under a second, the same every run', () => {
  const start = performance.now();
  const first = families(roomDocs, roomLinks, roomDecisions);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(first.filter(({ linked }) => !linked)).toHaveLength(120);
  expect(first.filter(({ linked }) => linked)).toHaveLength(75);
  expect(first.flatMap(({ drafts }) => drafts).filter(({ current }) => current)).toHaveLength(75);
  expect(families(roomDocs, roomLinks, roomDecisions)).toEqual(first);
});

it('lists families with the same name in the same order whatever order the documents arrive in', () => {
  const same = Array.from({ length: 120 }, (_, index) => [
    {
      docId: `s${index}a`, path: `Group ${index}/2026-01-01/SPA.pdf`,
    },
    { docId: `s${index}b`, path: `Group ${index}/2026-02-01/SPA.pdf` },
  ]).flat();
  const stored = Array.from({ length: 120 }, (_, index) => revisions(`s${index}a`, `s${index}b`));
  const forward = families(same, [], stored).map(({ drafts }) => drafts.map(({ docId }) => docId).sort());
  const backward = families([...same].reverse(), [], stored)
    .map(({ drafts }) => drafts.map(({ docId }) => docId).sort());
  expect(forward).toHaveLength(120);
  expect(backward).toEqual(forward);
});

it.each(['auto', 'linked'] as const)('clears automatic latest for conflicting %s current selections', (mode) => {
  const links = [read('a', mode, 'a', true), read('b', mode, 'a', true)];
  const decision = { ...revisions('a', 'b'), latestVersionId: 'b' };
  const { families: [family] } = applyFamilyLinks([agreement, revision], links, [decision]);
  expect(family.latestVersionId).toBeUndefined();
  expect(family.drafts.some(({ current }) => current)).toBe(false);
});

it('leaves current unknown when a linked selection is gone and two drafts remain without saved order', () => {
  const links = [read('a', 'linked', 'x'), read('b', 'linked', 'x'), read('x', 'linked', 'x', true)];
  const [family] = families([agreement, revision, { ...attachment, gone: true }], links);
  expect(family).toMatchObject({ chosen: false, selectedDocId: 'x' });
  expect(family.latestVersionId).toBeUndefined();
  expect(family.drafts.some(({ current }) => current)).toBe(false);
});

it('uses saved order for a missing linked selection and marks every live rendition of the winner', () => {
  const copy = { ...revision, docId: 'b-copy' };
  const docs = [agreement, revision, copy, { ...arrival, gone: true }];
  const links = docs.map(({ docId }) => read(docId, 'linked', 'spa', docId === 'c'));
  const { versions } = revisions('a', 'b', 'c');
  const decision = {
    versions: [versions[0], { ...versions[1], renditions: ['b', 'b-copy'] }, versions[2]],
    order: [['a', 'b'], ['b', 'c']],
    latestVersionId: 'c',
  } as const;
  const [family] = families(docs, links, [decision]);
  expect(family).toMatchObject({ chosen: false, selectedDocId: 'c', latestVersionId: 'b' });
  expect(family.drafts.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['b', 'b-copy']);
});

it('counts two live renditions as one surviving linked version without saved order', () => {
  const docs = [revision, { ...revision, docId: 'b-copy' }, { ...arrival, gone: true }];
  const links = docs.map(({ docId }) => read(docId, 'linked', 'spa', docId === 'c'));
  const { versions } = revisions('b', 'c');
  const decision = { versions: [{ ...versions[0], renditions: ['b', 'b-copy'] }, versions[1]] };
  const [family] = families(docs, links, [decision]);
  expect(family.latestVersionId).toBe('b');
  expect(family.drafts.map(({ current }) => current)).toEqual([true, true, false]);
});

it('makes the sole surviving automatic version current when the selected draft is gone', () => {
  const docs = [{ ...agreement, gone: true }, revision];
  const [family] = families(docs, [read('a', 'auto', null, true)], [revisions('a', 'b')]);
  expect(family).toMatchObject({ linked: false, chosen: false, selectedDocId: 'a', latestVersionId: 'b' });
  expect(family.drafts.map(({ current }) => current)).toEqual([false, true]);
});

it.each([false, true])('describes a missing linked selection with stored versions set to %s', (stored) => {
  const links = [read('a', 'linked', 'spa', true), read('b', 'linked', 'spa')];
  const decisions = stored ? [revisions('a', 'b')] : undefined;
  const [family] = families([{ ...agreement, gone: true }, revision], links, decisions);
  expect(familyBlock(family, new Map(), (id) => id)).toContain(
    'Current version is the most recent remaining draft; the chosen draft is no longer in the room.',
  );
});
