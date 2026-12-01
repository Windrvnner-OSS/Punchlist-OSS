/** A deal's questions, and one question by its number or its id, handed back as data (#1616). */
import { z } from 'zod';
import type { Question } from '../../domain/model';
import { fail, notFound, rejected, type Result } from '../../domain/result';
import { defineAction } from '../action';
import { dealQuestions } from '../state';
import { dealField, pageField, paged, readDeal } from './reads';

/** a question as a person tells two of one number apart: its number and its id */
const questionLine = (question: Question) => `Q${question.n} [${question.id}]`;

/** Only digits that read back as written are a number ("7", not "007"); "Q7" is not, and an id is anything else. */
const isNumber = (text: string) => /^\d+$/.test(text) && String(Number(text)) === text;

function pickQuestion(questions: Question[], wanted: string): Result<Question> {
  const matches = isNumber(wanted)
    ? questions.filter((question) => question.n === Number(wanted))
    : questions.filter((question) => question.id === wanted);
  if (matches.length === 0) return fail(notFound('Question not found', wanted));
  if (matches.length > 1) {
    return fail(rejected(`More than one question is numbered ${wanted}: ${matches.map(questionLine).join('; ')}`));
  }
  return { ok: true, value: matches[0] };
}

export const ListQuestions = defineAction({
  name: 'ListQuestions',
  description: "List a deal's questions by number, a page at a time",
  confirms: false,
  input: z.object({ deal: dealField, page: pageField }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    const rows = dealQuestions(store.get(), deal.value.id);
    return { ok: true, value: paged(rows, input.page) };
  },
});

export const GetQuestion = defineAction({
  name: 'GetQuestion',
  description: "Read one of a deal's questions by its number or its id",
  confirms: false,
  input: z.object({ deal: dealField, question: z.string().min(1).describe("A question's id or its number") }),
  async run(store, input) {
    const deal = await readDeal(store, input.deal);
    if (!deal.ok) return deal;
    return pickQuestion(dealQuestions(store.get(), deal.value.id), input.question);
  },
});
