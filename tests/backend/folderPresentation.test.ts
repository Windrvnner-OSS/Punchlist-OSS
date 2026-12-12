// @vitest-environment node
import { expect, it } from 'vitest';
import { fitFolderPresentation } from '../../src/backend/agentFolderResult';
import { doc } from './reviewKit';

const fittingCount = '\n1 more batch found passages, past what fits here: search the folder for what they hold.';
const names = '\nUnavailable files:\n- ';
const directory = 'Planning consents and determinations for applications awaiting review';
const longPath = `Permits/${Array(4).fill(directory).join('/')}/Drainage Determination.pdf`;
const firstDoc = { dealId: 'd1', rec: doc(1, 'Grid Consent.pdf') };
const laterDoc = { dealId: 'd1', rec: doc(2, 'Land Access Consent.pdf') };
const listing = { before: new Set([firstDoc, laterDoc]), line: (sent: typeof firstDoc) => sent.rec.name };

it('keeps the retry path when one compact citation and an overflow notice fit', () => {
  const full = `Document 1: ${firstDoc.rec.docId}. Review in June. ${'The original consent extends. '.repeat(8)}`;
  const short = `Document 1: passages at ${[2, 4, 7, 9].map((page) => `${firstDoc.rec.docId} p. ${page}`).join(', ')}.`;
  const later = `Document 2: passages at ${[3, 5, 6, 10, 11, 13]
    .map((page) => `${laterDoc.rec.docId} p. ${page}`).join(', ')}.`;
  const findings = [
    { full, short, cited: [firstDoc] },
    {
      full: `Document 2: ${'Lender consent is required to extend the permit. '.repeat(15)}`,
      short: later,
      cited: [laterDoc],
    },
  ];
  const room = 1 + short.length + fittingCount.length + names.length + longPath.length;
  const fitted = fitFolderPresentation(findings, [longPath], listing, room);
  expect(fitted.found.lines).toEqual([short, fittingCount.slice(1)]);
  expect(fitted.names).toBe(names + longPath);
  expect(fitted.found.used + fitted.names.length).toBe(room);
});

it('keeps both verified places when their compact lines and the path fit', () => {
  const path = `Permits/${directory}/Drainage Determination.pdf`;
  const firstPlace = `Document 1: passages at ${firstDoc.rec.docId} p. 2.`;
  const laterPlaces = `Document 2: passages at ${laterDoc.rec.docId} p. 5, ${laterDoc.rec.docId} p. 6.`;
  const findings = [
    {
      full: `Document 1: ${firstDoc.rec.docId}. Lender consent is required to extend the permit. `
        + `[${firstDoc.rec.docId} p. 2]`,
      short: firstPlace,
      cited: [firstDoc],
    },
    {
      full: `Document 2: ${'Lender consent is required to extend the permit. '.repeat(6)}`,
      short: laterPlaces,
      cited: [laterDoc],
    },
  ];
  const room = 2 + firstPlace.length + laterPlaces.length + names.length + path.length;
  const fitted = fitFolderPresentation(findings, [path], listing, room);
  expect(fitted.names).toBe(names + path);
  expect(fitted.found.lines).toEqual([firstPlace, laterPlaces]);
  expect(fitted.found.used + fitted.names.length).toBe(room);
});

it('keeps all existing citation lines and the retry path when counting overflow would cost more', () => {
  const opened = { dealId: 'd1', rec: doc(1, 'Grid Consent.pdf') };
  const path = 'Permits/Drainage Determination.pdf';
  const findings = ['Document 1', 'Document 2'].map((label) => ({
    full: `${label}: ${'Lender consent is required to extend the permit. '.repeat(6)}`,
    short: `${label}: passages at ${opened.rec.docId} p. 2.`,
    cited: [opened],
  }));
  const names = `\nUnavailable files:\n- ${path}`;
  const evidenceLength = findings.reduce((sum, finding) => sum + 1 + finding.short.length, 0);
  const listing = { before: new Set([opened]), line: () => 'Grid Consent.pdf' };
  const fitted = fitFolderPresentation(findings, [path], listing, evidenceLength + names.length);
  expect(fitted.found.lines).toEqual(findings.map((finding) => finding.short));
  expect(fitted.found.over).toEqual([]);
  expect(fitted.names).toBe(names);
});

it('The family omission notice shares the folder result budget', () => {
  const docs = Array.from({ length: 240 }, (_, index) => ({
    dealId: 'd1', rec: doc(index + 10, `Lease consent ${index}.pdf`),
  }));
  const findings = docs.map((sent) => ({
    full: `Reviewed ${sent.rec.name} for the signed consent. The date is recorded on p. 2.`,
    short: `Relevant passage in ${sent.rec.name}, p. 2.`,
    cited: [sent],
  }));
  const budget = findings.reduce((total, finding) => total + finding.short.length + 1, 0);
  const familyNotice = '\n240 more families not shown.';
  const fitted = fitFolderPresentation(findings, [], { ...listing, before: new Set(docs) }, budget,
    () => ({ text: familyNotice, keep() {} }));
  expect(fitted.families).toBe(familyNotice);
  expect(fitted.found.used + fitted.families.length).toBeLessThanOrEqual(budget);
});

it('counts the unavailable files that do not fit instead of leaving them out silently', () => {
  const paths = ['Permits/Grid Consent.pdf', 'Permits/Land Access Consent.pdf', 'Permits/Drainage Determination.pdf'];
  const notice = '\n2 more unavailable files not shown.';
  const room = names.length + paths[0].length + notice.length;
  const fitted = fitFolderPresentation([], paths, listing, room);
  expect(fitted.names).toBe(`${names}${paths[0]}${notice}`);
  expect(fitted.names.length).toBeLessThanOrEqual(room);
});

it('shows every unavailable file with no notice when they all fit', () => {
  const paths = ['Permits/Grid Consent.pdf', 'Permits/Land Access Consent.pdf'];
  const room = names.length + paths.join('\n- ').length + 100;
  expect(fitFolderPresentation([], paths, listing, room).names).toBe(`${names}${paths.join('\n- ')}`);
});
