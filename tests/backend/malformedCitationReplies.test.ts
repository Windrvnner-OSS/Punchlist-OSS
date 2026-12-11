import { expect, it } from 'vitest';
import { ask, deal, doc, finding, setup, val, type Call } from './reviewKit';

const CREDIT = doc(1, 'Credit Agreement.docx', { summary: 'Credit margin and maturity.', keywords: ['margin'] });
const exact = 'Interest accrues at three percent.';
const uncited = 'The rate changes on completion.';
const malformed = [[{ sentence: exact, cites: [1] }, { sentence: uncited }]];
const kept = `${exact} [^1] ${uncited}`;
const sources = [{ doc: CREDIT.docId, page: 1, quote: exact }];
const message = 'What margin does the credit agreement state?';
const pageText = async () => exact;

it.each(['search', 'folder'] as const)('keeps readable %s units after correction fails', async (site) => {
  const document = { ...CREDIT, rel: 'Debt/Credit Agreement.docx' };
  const s = setup((call) => {
    if (call.prompt.includes('Find what ')) {
      return call.prompt.includes('Send the whole reply again')
        ? { text: [], sources: [] }
        : { text: malformed, sources };
    }
    if (call.prompt.includes('This is turn 1 of')) {
      return site === 'search' ? { tool: 'search', what: 'documents', query: 'margin' }
        : { tool: 'folder', folder: 'Debt', lookFor: 'margin' };
    }
    return { text: [[{ sentence: 'Could not verify.', absent: true }]], sources: [] };
  }, { d1: [document] }, { pageText });
  await deal(s.repo);
  const answer = val(await s.ai.answer(ask(message)));
  const steps = answer.research!.steps;
  const found = steps.flatMap((step) => step.found ?? []);
  expect(found).toContainEqual(expect.objectContaining({ where: expect.stringContaining('p. 1') }));
  expect(s.calls.filter(({ prompt }) => prompt.includes('Find what '))).toHaveLength(2);
  expect(s.calls.some(({ prompt }) => !prompt.includes('Find what ') && prompt.includes(uncited))).toBe(true);
});

const keepsMalformed = '%s keeps readable units after a failed correction';
it.each(['draft', 'reassess', 'chat', 'memo'] as const)(keepsMalformed, async (site) => {
  const reads: Call[] = [];
  const s = setup((call) => {
    if (call.prompt.includes('"ratings"')) return { ratings: [{ id: 'f_1', rating: 'High' }] };
    if (site === 'memo' && !call.prompt.includes('Write up')) return { paragraphs: ['Summary.'] };
    reads.push(call);
    if (reads.length > 1) return { status: 'none', text: [], body: [], paragraphs: [], sources: [] };
    return { status: 'found', text: malformed, body: malformed, paragraphs: malformed, sources };
  }, { d1: [CREDIT] }, { pageText });
  await deal(s.repo);
  await finding(s.repo, 'f_1', 'Credit margin', {
    sources: [{ doc: CREDIT.name, docId: CREDIT.docId, loc: 'p. 1' }],
  });
  const attachments = [{ docId: CREDIT.docId, doc: CREDIT.name }];
  const result = site === 'chat' ? val(await s.ai.answer(ask(message, { attachments })))
    : site === 'draft' ? val(await s.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText: message }))
      : site === 'reassess' ? val(await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' }))
        : val(await s.ai.memo!('d1')).risks?.[0];
  expect(result && ('text' in result ? result.text : result.body?.[0])).toBe(kept);
  expect(result?.sources).toMatchObject([{ quote: exact, quoteConfirmed: true }]);
  expect(reads).toHaveLength(site === 'chat' ? 2 : 3);
  expect(reads[1].prompt).toContain('needs exactly one');
});
