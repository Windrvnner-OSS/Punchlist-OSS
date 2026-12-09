import { z } from 'zod';
import { responseWithCitations } from '../domain/cite';
import { samePerson } from '../domain/names';
import { Draft, FindingId, Source, type Question } from '../domain/model';
import { changedElsewhere } from './changedElsewhere';
import { sameConfirmationValue } from './confirmationValues';
import type { State } from './state';

const draftAcceptanceBase = z.strictObject({
  rev: z.number().int(),
  response: z.string(),
  draft: Draft.strict().extend({ sources: z.array(Source.strict()) }),
  linkedFinding: FindingId.nullable(),
  findingRev: z.number().int().optional(),
});

type DraftAcceptanceBase = z.output<typeof draftAcceptanceBase>;

export function shownDraftBase(state: State, question: Question): DraftAcceptanceBase | undefined {
  if (!question.draft) return;
  const { rev, draft, linkedFinding } = question;
  return {
    rev, response: responseWithCitations(question), draft, linkedFinding: linkedFinding ?? null,
    findingRev: linkedFinding ? state.findings[linkedFinding]?.rev : undefined,
  };
}

export function checkDraftBase(
  state: State, questionId: string, base: DraftAcceptanceBase, actor: string | undefined,
) {
  const question = state.questions[questionId];
  const linked = base.linkedFinding;
  if (!question || question.rev !== base.rev || responseWithCitations(question) !== base.response
    || (question.linkedFinding ?? null) !== linked || !sameConfirmationValue(question.draft, base.draft)
    || !samePerson(state.user?.name, actor) || linked && state.findings[linked]?.rev !== base.findingRev) {
    return changedElsewhere('conflict');
  }
}

export function acknowledgedDraftBase(
  state: State, questionId: string, base: DraftAcceptanceBase, opId: string | undefined, response: string,
): DraftAcceptanceBase | undefined {
  const revisions = opId ? state.ops[opId]?.resultRevs : undefined;
  const rev = revisions?.[questionId];
  if (rev === undefined) return;
  const findingRev = base.linkedFinding ? revisions?.[base.linkedFinding] ?? base.findingRev : undefined;
  return { ...base, rev, response, findingRev };
}
