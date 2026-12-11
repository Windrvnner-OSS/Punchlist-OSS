// @vitest-environment node
import { expect, it } from 'vitest';
import { completeMemoRisk } from '../../src/backend/memoRiskCitations';
import { ask, deal, doc, finding, setup, val } from './reviewKit';

const credit = doc(1, 'Credit Agreement.docx', { pages: 3 });
const exact = 'Interest accrues at three percent.';
const invented = 'Interest accrues at five percent.';
const cite = (page: number, quote = exact) => ({ doc: credit.docId, page, quote });
const cases = [
  'swapped place', 'leading paragraph', 'lost place', 'fixed quote', 'added citation', 'replaced unplaced citation',
] as const;
const scenarios = (['memo', 'reassess', 'chat'] as const).flatMap((site) =>
  (site === 'memo' ? [2] : [2, 120]).flatMap((count) => cases.map((scenario) => ({ site, count, scenario }))));

it.each(scenarios)('$site with $count paragraphs handles $scenario', async ({ site, count, scenario }) => {
  const unplaced = scenario === 'replaced unplaced citation';
  const added = scenario === 'added citation';
  const lost = scenario === 'lost place';
  const tail = Array.from({ length: count - 1 }, (_, index) => `Facility ${index + 1} is active. [^2]`);
  const original = [`${invented} [^1]${lost ? ' [^3]' : ''}`, ...tail];
  const hasCorrection = unplaced || added;
  if (hasCorrection) original[1] = added ? 'The facility is active.' : 'The facility is active. [^3]';
  const corrected = [`${exact} [^1]`, ...tail];
  if (scenario === 'leading paragraph') corrected.unshift('The facility is active.');
  const firstSources = [cite(1, invented), cite(2)];
  if (lost || unplaced) firstSources.push(cite(lost ? 3 : 999));
  const correctedSources = [cite(scenario === 'swapped place' ? 3 : 1), cite(2)];
  const s = setup((call) => {
    if (call.prompt.includes('"ratings"')) return { ratings: [{ id: 'f_1', rating: 'High' }] };
    if (site === 'memo' && !call.prompt.includes('Write up')) return { paragraphs: ['A credit facility.'] };
    const fixing = /Send the whole reply again|Put the whole answer right/.test(call.prompt);
    const paragraphs = fixing ? corrected : original;
    const sources = fixing ? correctedSources : firstSources;
    if (site === 'chat') return { text: paragraphs, sources, ...(fixing ? { offer: 'Follow up?' } : {}) };
    return { [site === 'memo' ? 'paragraphs' : 'body']: paragraphs, sources };
  }, { d1: [credit] }, { pageText: async () => exact });
  s.svc.offered.thorough = s.svc.offered.standard;
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Credit margin', {
    sources: [{ doc: credit.name, docId: credit.docId, loc: 'p. 1' }],
  });
  const attachments = [{ docId: credit.docId, doc: credit.name }];
  const result = site === 'memo' ? val(await s.ai.memo!('d1')).risks?.[0]
    : site === 'reassess' ? val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }))
      : val(await s.ai.answer(ask('What margin applies?', { attachments })));
  const accepted = scenario === 'fixed quote' || added || unplaced;
  const body = result && ('text' in result ? result.text.split('\n\n') : result.body);
  expect(body).toHaveLength(count);
  expect(body?.[0]).toBe(accepted ? corrected[0] : original[0]);
  expect(result?.sources?.[0]).toMatchObject(accepted
    ? { quote: exact, quoteConfirmed: true } : { quote: invented, quoteUnconfirmed: true });
  if (!accepted) expect(result).not.toHaveProperty('offer');
});

it('chat keeps citations at the end of their units across line and paragraph breaks', async () => {
  const sentence = 'Interest accrues\nat three percent.';
  const text = [[{ sentence, cites: [1] }], [{ sentence: 'The facility remains active.', cites: [2] }]];
  const s = setup(() => ({ text, sources: [cite(1), cite(2)] }),
  { d1: [credit] }, { pageText: async () => exact });
  await deal(s.repo);
  const attachments = [{ docId: credit.docId, doc: credit.name }];
  const answer = val(await s.ai.answer(ask('What margin applies?', { attachments })));
  expect(answer.text).toBe(`${sentence} [^1]\n\nThe facility remains active. [^2]`);
});

it('compares 120 memo paragraphs before the separate two-paragraph retry limit', () => {
  const paragraphs = Array.from({ length: 120 }, (_, index) =>
    [{ sentence: `Facility ${index + 1} remains active.`, cites: [1] }]);
  const original = { paragraphs, sources: [cite(1, invented)] };
  const complete = completeMemoRisk(new Set(), (text, citations) => ({
    invalid: [],
    text,
    sources: citations.map(({ page }) => ({ doc: credit.name, docId: credit.docId, loc: `p. ${page}` })),
  }));
  expect(complete(original, { paragraphs, sources: [cite(2)] }, [])).toBe(false);
  expect(complete(original, { paragraphs, sources: [cite(1)] }, [])).toBe(true);
});

it.each([2, 120])('keeps all %i draft paragraphs when a correction moves a citation', async (count) => {
  const original = [
    `${invented} [^1]`,
    ...Array.from({ length: count - 1 }, (_, index) => `Facility ${index + 1} is active. [^2]`),
  ];
  const s = setup((_call, attempt) => ({
    status: 'found',
    text: attempt === 1 ? original.join('\n\n') : [`${exact} [^1]`, ...original.slice(1)].join('\n\n'),
    sources: attempt === 1 ? [cite(1, invented), cite(2)] : [cite(1), cite(3)],
  }), { d1: [credit] }, { pageText: async () => exact });
  s.svc.offered.thorough = s.svc.offered.standard;
  await deal(s.repo);
  const result = val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: 'What margin applies?' }));
  expect(result.text.split('\n\n')).toEqual(original);
  expect(result.sources).toMatchObject([{ loc: 'p. 1', quoteUnconfirmed: true }, { loc: 'p. 2' }]);
});
