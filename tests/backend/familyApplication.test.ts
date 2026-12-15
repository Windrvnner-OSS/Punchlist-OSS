// @vitest-environment node
import type { ComparisonPair } from '../../src/backend/blacklines';
import { expect, it } from 'vitest';
import { applyFamilyLinks } from '../../src/backend/familyLinks';
import { draftOf } from '../../src/backend/families';
import { familyDraftRefs, visibleFamily } from '../../src/backend/familyClues';
import { reportCandidates, reportFamilyPresence } from '../../src/backend/reportsKit';
import { read } from '../../src/backend/reportRead';
import type { DocRecord } from '../../src/backend/documents';
import type { Source } from '../../src/domain/model';
import { kit, where } from './reportsFixtures';

function document(docId: string, extension = 'pdf'): DocRecord {
  const name = `Report ${docId}.${extension}`;
  return { docId, name, hash: docId, rel: name, folder: 'Room', size: 1, pages: 20 };
}

const old = document('old');
const pdf = document('pdf');
const word = document('word', 'docx');
const attachment = document('attachment');
const docs = [old, pdf, word, attachment];
const records = new Map(docs.map((doc) => [doc.docId, doc]));
const versions = [
  { id: 'old', renditions: ['old'], completeness: 'complete' as const },
  { id: 'pdf', renditions: ['pdf', 'word'], completeness: 'complete' as const },
];
const decision = { versions, latestVersionId: 'pdf', lastCompleteVersionId: 'pdf' };
const drafts = docs.map((doc) => draftOf(doc));
const link = (docId: string, mode: 'auto' | 'alone', current = false) => ({
  inConflict: false,
  link: { id: docId, docId, dealId: 'd1', rev: 1, createdAt: '', updatedAt: '', mode, current, family: null },
});
const presence = (family: ReturnType<typeof applyFamilyLinks>['families'][number]) =>
  reportFamilyPresence('d1', family, records, () => 'Room')!;

it('selects the readable Word rendition of the newest version and retains a manual rendition choice', () => {
  const [family] = applyFamilyLinks(drafts, [], [decision]).families;
  expect(presence(family)).toMatchObject({ selected: 'word', currentRenditions: ['pdf', 'word'] });
  expect(presence(family).text).toContain('newest by evidence');
  const [chosen] = applyFamilyLinks(drafts, [link('pdf', 'auto', true)], [decision]).families;
  expect(presence(chosen)).toMatchObject({ selected: 'pdf', currentRenditions: ['pdf', 'word'] });
  expect(presence(chosen).text).toContain('current chosen');
});

it('clears hidden latest and invalidates a stored latest when its rendition membership changes', () => {
  const [family] = applyFamilyLinks(drafts, [], [decision]).families;
  const projected = presence(visibleFamily(family, new Set(['pdf', 'word'])));
  expect(projected.selected).toBeNull();
  expect(projected.text).not.toContain('newest by evidence');
  const [unlinked] = applyFamilyLinks(drafts, [link('word', 'alone')], [decision]).families;
  expect(unlinked.latestVersionId).toBeUndefined();
  expect(unlinked.drafts.map(({ docId }) => docId)).toEqual(['old', 'pdf']);
});

it('keeps gone drafts and lists one history entry per revision with separate attachments', () => {
  const stored = { ...decision, attachments: ['attachment'] };
  const withGone = drafts.map((draft) => ({ ...draft, gone: draft.docId === 'old' }));
  const [family] = applyFamilyLinks(withGone, [], [stored]).families;
  const history = familyDraftRefs(family, records, { room: 'Room', closed: new Map() });
  expect(history).toHaveLength(2);
  expect(history[0]).toMatchObject({ docId: 'old', gone: true });
  expect(history[1]).toMatchObject({ renditionIds: ['pdf', 'word'], attachmentIds: ['attachment'] });
});

it.each(['full', 'partial'] as const)('admits readable %s backing renditions and retains last complete', (scope) => {
  const backing = { scope, original: 'old' };
  const stored = { versions: [versions[0], { ...versions[1], backing }], latestVersionId: 'pdf',
    lastCompleteVersionId: scope === 'full' ? 'pdf' : 'old' };
  const pair: ComparisonPair = {
    kind: 'comparisonBackedLatest', versionId: 'pdf', scope, originalDocId: 'old',
  };
  const pairs = new Map<string, ComparisonPair>([
    ['pdf', pair], ['word', pair],
    ['attachment', false],
  ]);
  for (const [hidden, selected] of [[[], 'word'], [['word'], 'pdf'], [['word', 'pdf'], null]] as const) {
    const result = reportCandidates(docs, { where, shut: new Set<string>(hidden), blacklines: pairs }, [], [stored]);
    expect(result.docs.map(({ docId }) => docId)).toEqual(['old', ...['pdf', 'word'].filter(
      (id) => !new Set<string>(hidden).has(id),
    )]);
    const [family] = applyFamilyLinks(drafts, [], [stored]).families;
    const projected = presence(visibleFamily(family, new Set<string>(hidden)));
    expect(projected.selected).toBe(selected);
    if (selected) {
      expect(projected.latestBacking?.scope).toBe(scope);
      expect(projected.lastCompleteVersionId).toBe(stored.lastCompleteVersionId);
      expect(result.familyOf.get(selected)).toBe(result.familyOf.get('old'));
    }
  }
});

it('prompts for the report target when its original is attached first', async () => {
  const quote = 'Parcel 1 lacks consent.';
  const h = kit(docs, { answer: () => ({
    issues: [{ title: 'Missing consent', body: [`${quote} [^1]`], sources: [{ doc: 'word', page: 3, quote }] }],
  }) });
  const sentIds: string[] = [];
  const send = h.k.send;
  h.k.send = async (record, share, model) => {
    const original = (await send(old, share, model))!;
    const target = (await send(record, share, model))!;
    const sent = [...original.sent, ...target.sent];
    sentIds.push(...sent.map(({ rec }) => rec.docId));
    return { ...target, sent, files: [...original.files, ...target.files] };
  };
  const [family] = applyFamilyLinks(drafts, [], [decision]).families;
  h.k.family = () => presence(family);
  expect(await read(h.k, word, [], false)).toMatchObject({ doc: 'word', current: 'word' });
  expect(sentIds).toEqual(['old', 'word']);
  expect([...h.findings.values()][0].issue?.sources).toEqual([
    expect.objectContaining({ docId: 'word', loc: 'p. 3', quote }),
  ]);
  expect(h.calls[0].prompt).toContain('word is a report by an outside advisor');
  expect(h.calls[0].prompt).toContain('newest by evidence');
  expect(h.calls[0].prompt).not.toContain('Otherwise decide which');
});

it.each([[word, pdf], [pdf, word]])('pools validated issues across renditions %j then %j', async (first, second) => {
  const quote = 'Parcel 1 lacks consent.';
  const h = kit(docs, { answer: ({ name }) => ({
    issues: [{
      title: 'Missing consent',
      body: ['Parcel 1 lacks consent. [^1]'],
      sources: [{ doc: name === first.name ? first.docId : second.docId, page: name === first.name ? 1 : 2, quote }],
    }],
  }) });
  const [family] = applyFamilyLinks(drafts, [], [decision]).families;
  h.k.family = () => presence(family);
  const added: Source[] = [];
  h.k.cite = async (_id, sources) => {
    added.push(...sources);
    return true;
  };
  await Promise.all([read(h.k, first, [], false), read(h.k, second, [], false)]);
  await read(h.k, second, [], false);
  expect(h.findings.size).toBe(1);
  expect(added).toContainEqual(expect.objectContaining({ docId: second.docId, loc: 'p. 2', quote }));
});

it.each([
  'relationFamilies', 'runRelations', 'retainedRelations', 'relationRead', 'relationRound', 'documentNeighbours',
  'datedFamilies', 'markedFamilies', 'namedRelation', 'seriesWords', 'instrumentWords', 'relationWords',
  'CADENCE', 'subjectWords', 'filingNote', 'runningPeriod', 'periodCue', 'partWords', 'MARK_', 'documentRelations',
])('has removed the old family rule %s', async (symbol) => {
  const { readFile, readdir } = await import('node:fs/promises');
  const paths = [
    'families.ts', 'blacklines.ts', 'ai.ts', 'documentDates.ts', 'documents.ts', 'familyEvidence.ts',
    '../control.ts', '../controlEntries.ts',
  ];
  const sources = await Promise.all(paths.map((path) => readFile(`src/backend/${path}`, 'utf8')));
  expect(sources.join('\n')).not.toMatch(new RegExp(`\\b${symbol}`));
  expect(await readdir('src/backend')).not.toContain(symbol + '.ts');
});

it.each([word, pdf])('accepts drops from either current rendition', (rec) => {
  const prior = { doc: 'old', advisor: '', issues: [{ title: 'Consent', finding: 'f1' }] };
  const [family] = applyFamilyLinks(drafts, [], [decision]).families;
  const h = kit(docs, { answer: () => ({ issues: [], dropped: ['E1'], current: 'old' }) });
  h.k.family = () => ({ ...presence(family), selected: 'missing' });
  return expect(read(h.k, rec, [prior], false)).resolves.toMatchObject({ current: 'pdf', dropped: ['f1'] });
});

it('keeps distinct issues with the same title when the evidence differs', async () => {
  const h = kit(docs, { answer: ({ name }) => {
    const id = name === word.name ? word.docId : pdf.docId;
    const quote = `Parcel ${id} lacks consent.`;
    return { issues: [{ title: 'Missing consent', body: [`${quote} [^1]`], sources: [{ doc: id, page: 1, quote }] }] };
  } });
  const [family] = applyFamilyLinks(drafts, [], [decision]).families;
  h.k.family = () => presence(family);
  await read(h.k, word, [], false);
  await read(h.k, pdf, [], false);
  expect(h.findings.size).toBe(2);
});

it.each(['partial', 'full'] as const)('retains sibling evidence under %s comparison coverage', async (scope) => {
  const stored = { ...decision, versions: [versions[0], { ...versions[1], backing: { scope, original: 'old' } }] };
  const prior = { doc: 'old', advisor: '', issues: [{ title: 'Consent', finding: 'f1' }] };
  const sibling = { doc: 'pdf', advisor: '', issues: [{ title: 'Consent', covered: 'f1' }] };
  const [family] = applyFamilyLinks(drafts, [], [stored]).families;
  const h = kit(docs, { answer: () => ({ issues: [], dropped: ['E1'] }) });
  h.k.family = () => presence(family);
  const before = scope === 'full' ? [prior, sibling] : [prior];
  expect(await read(h.k, word, before, false)).toMatchObject({ dropped: [] });
});

it('uses the validated reply fallback when latest is unknown', async () => {
  const [family] = applyFamilyLinks(drafts, [], [{ versions }]).families;
  const h = kit(docs, { answer: () => ({ issues: [], current: 'pdf' }) });
  h.k.family = () => presence(family);
  expect(await read(h.k, word, [], false)).toMatchObject({ current: 'pdf' });
  expect(h.calls[0].prompt).toContain('Otherwise decide which');
});

it('honors a choice on either comparison side and rejects a pairing vetoed by an unlink', async () => {
  const { familyCleanDraft } = await import('../../src/backend/blacklines');
  const pairing = { kind: 'paired' as const, original: ['old'], clean: ['pdf', 'word'] };
  expect(familyCleanDraft('attachment', pairing, [])).toBe('pdf');
  const chosen = [link('word', 'auto', true)];
  expect(familyCleanDraft('attachment', pairing, chosen, { readable: new Set(['pdf']) })).toBe('word');
  expect(familyCleanDraft('attachment', pairing, [link('old', 'auto', true)])).toBe('old');
  expect(familyCleanDraft('attachment', pairing, [link('pdf', 'alone')])).toBeNull();
});

it('requires a typed pairing before admitting comparison-backed report targets', () => {
  const stored = {
    ...decision,
    versions: [versions[0], { ...versions[1], backing: { scope: 'full' as const, original: 'old' } }],
  };
  const result = reportCandidates(docs, { where, shut: new Set(), blacklines: new Map() }, [], [stored]);
  expect(result.docs.map(({ docId }) => docId)).toEqual(['old', 'attachment']);
});

it('uses a chosen rendition when both sides are linked to the comparison', async () => {
  const { familyCleanDraft } = await import('../../src/backend/blacklines');
  const pairing = { kind: 'paired' as const, original: ['old'], clean: ['pdf', 'word'] };
  const links = [link('attachment', 'auto'), link('old', 'auto'), link('word', 'auto', true)].map((read) => ({
    ...read, link: { ...read.link, mode: 'linked' as const, family: 'family' },
  }));
  expect(familyCleanDraft('attachment', pairing, links)).toBe('word');
});

it.each([
  { comparisonFirst: false, page: 2 },
  { comparisonFirst: false, page: 3 },
  { comparisonFirst: true, page: 2 },
  { comparisonFirst: true, page: 3 },
])('reconciles a partial comparison in either read order ($comparisonFirst, p. $page)', async (test) => {
  const stored = {
    versions: [versions[0], {
      id: 'word', renditions: ['word'], completeness: 'partial' as const,
      backing: { scope: 'partial' as const, original: 'old', originalPages: [2] },
    }],
    latestVersionId: 'word', lastCompleteVersionId: 'old',
  };
  const [family] = applyFamilyLinks(drafts, [], [stored]).families;
  const source = { docId: 'old', doc: old.name, loc: `p. ${test.page}`, quote: 'Outstanding consent' };
  const finding = { id: 'f1', title: 'Consent', report: 'old', evidence: { body: [], sources: [source] } };
  const h = kit(docs, {
    findings: new Map([['f1', finding]]),
    answer: () => test.comparisonFirst
      ? { issues: [{ covered: 'f1', pastOnly: true, sources: [{ doc: 'old', page: test.page, quote: source.quote }] }] }
      : { issues: [], dropped: ['E1'] },
  });
  h.k.family = () => presence(family);
  const before = test.comparisonFirst
    ? [{ doc: 'word', advisor: '', issues: [] }]
    : [{ doc: 'old', advisor: '', issues: [{ title: 'Consent', finding: 'f1' }] }];
  const result = await read(h.k, test.comparisonFirst ? old : word, before, false);
  expect(result).toMatchObject({ dropped: test.page === 2 ? ['f1'] : [] });
});

it('lists the live rendition as current when the chosen rendition of the newest version is gone', () => {
  const goneChoice = docs.map((doc) => draftOf(doc, undefined, doc.docId === 'pdf'));
  const [family] = applyFamilyLinks(goneChoice, [link('pdf', 'auto', true)], [decision]).families;
  expect(family.selectedDocId).toBe('pdf');
  const history = familyDraftRefs(family, records, { room: 'Room', closed: new Map() });
  expect(history.map(({ docId, current }) => [docId, current])).toEqual([['old', false], ['word', true]]);
});
