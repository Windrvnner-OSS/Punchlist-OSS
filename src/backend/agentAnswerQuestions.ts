import { questionIdsIn, questionsForIds } from './qaRow';

/** the question ids a text gives on a line of their own (each is the whole line), in order */
export const idsOnTheirOwn = (text: string): string[] => text.split('\n')
  .map((line) => line.trim())
  .filter((line) => questionIdsIn(line)[0] === line);

/** the question an offer drafts for the log, if it drafts one */
export function draftedQuestion(offer: unknown): string | undefined {
  const drafted = (offer as { question?: unknown } | null | undefined)?.question;
  return typeof drafted === 'string' ? drafted : undefined;
}

/** the offer as the model gave it, with the questions a drafted question names by id put back as `numbers` (#1105) */
export function offerOf(offer: unknown, numbers: ReadonlyMap<string, number>): unknown {
  const drafted = draftedQuestion(offer);
  if (drafted === undefined) return offer;
  return { ...(offer as object), question: questionsForIds(drafted, numbers) };
}
