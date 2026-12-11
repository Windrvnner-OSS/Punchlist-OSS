/** A deal's questions, and one question by its number or its id, handed back as data (#1616). */
import { z } from 'zod';
import type { Question } from '../../domain/model';
import { fail, notFound, rejected, type Result } from '../../domain/result';
import { defineAction } from '../action';
import { questionRows } from '../questionRows';
import { dealQuestions } from '../state';
import { dealField, pageField, paged, readDeal } from './reads';

/** a question as a person tells two of one number apart: its number and its id */
const questionLine = (question: Question) => `Q${question.n} [${question.id}]`;

/** Only digits that read back as written are a number ("7", not "007"); "Q7" is not, and an id is anything else. */
export const isQuestionNumber = (text: string) => /^\d+$/.test(text) && String(Number(text)) === text;

export function pickQuestion(questions: Question[], wanted: string): Result<Question> {
  const questionNumber = isQuestionNumber(wanted) ? Number(wanted) : undefined;
  const reference = { questionNumber };
  const matches = questionNumber === undefined
    ? questions.filter((question) => question.id === wanted)
    : questions.filter((question) => question.n === questionNumber);
  if (matches.length === 0) {
    return fail({ ...notFound('Question not found', questionNumber === undefined ? wanted : undefined), ...reference });
  }
  if (matches.length > 1) {
    const message = `More than one question is numbered ${wanted}: ${matches.map(questionLine).join('; ')}`;
    const detail = { ...reference, questionMatches: matches.map(({ id }) => ({ id })) };
    return fail({ ...rejected(message), ...detail });
  }
  return { ok: true, value: matches[0] };
}

const STATUSES = ['open', 'answered', 'closed', 'all', 'changed', 'versions'] as const;

export const ListQuestions = defineAction({
  name: 'ListQuestions',
  description: "List a deal's questions by number, a page at a time, with each row's marks, the status counts, "
    + 'the workstreams and the senders',
  confirms: false,
  input: z.object({
    deal: dealField,
    page: pageField,
    status: z.enum(STATUSES).optional()
      .describe('Which questions: open, answered, closed, changed (by the Q&A log), versions (in two versions) or all'),
    workstream: z.string().optional().describe('Only this workstream (capitals and accents ignored)'),
    text: z.string().optional()
      .describe('A phrase from a word start in the question, response, asker or number'),
    from: z.string().optional().describe('Only questions asked by this sender (capitals and accents ignored)'),
  }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const { rows, ...around } = questionRows(store.get(), deal.value.id, input);
    return { ok: true, value: { ...paged(rows, input.page), ...around } };
  },
});

export const GetQuestion = defineAction({
  name: 'GetQuestion',
  description: "Read one of a deal's questions by its number or its id, with its current and earlier drafts",
  confirms: false,
  input: z.object({ deal: dealField, question: z.string().min(1).describe("A question's id or its number") }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    return pickQuestion(dealQuestions(store.get(), deal.value.id), input.question);
  },
});
