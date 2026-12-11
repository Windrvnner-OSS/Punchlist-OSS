import { plainCited } from '../../domain/citedValue';
import { z } from 'zod';
import { citedParagraphsFromModel } from '../../domain/cite';
import { canonicalCited } from '../../domain/citedValue';
import { docKey, Source, wordingHash, type Finding } from '../../domain/model';
import { canonical } from '../../domain/versions';
import type { AuditDraft } from '../command';
import type { State } from '../state';
import { FindingBodyInput, sameEditValue } from './findingEditWords';

/**
 * The model reads the finding as it was when the update was requested. Anything a person or
 * another PC does while it runs is news the update has not read, compared against this when the reply lands.
 */
export const ReassessmentStart = z.object({
  body: FindingBodyInput.describe('The finding\'s detail when the update was asked for'),
  reviewed: z.any().describe('Who had reviewed it then, or null'),
  /** the sources then: one that is there when the reply lands and was not here was added meanwhile */
  sources: z.array(Source).describe('The documents it cited then'),
  /** The mark and linked responses are each captured as a string for comparison. */
  mark: z.string().describe('Its "May be out of date" mark then, as one string to compare'),
  responses: z.string().describe('The responses on its questions then, as one string to compare'),
  markedRound: z.string().optional().describe('The check round that had marked it then'),
});
const markOf = (f: Finding) => JSON.stringify([f.updated, f.updatedWhy, f.updatedOn ?? null]);
/** The response wording matters even when changing it would leave the same mark (#328). */
function responsesOn(state: Pick<State, 'questions'>, finding: Finding): string {
  return Object.values(state.questions)
    .filter((question) => question.dealId === finding.dealId && question.linkedFinding === finding.id)
    .filter((question) => plainCited(question.response).trim())
    .map((question) => `${question.id}:${wordingHash(plainCited(question.response))}`)
    .sort()
    .join(' ');
}

export const startOf = (state: Pick<State, 'questions'>, finding: Finding): z.infer<typeof ReassessmentStart> => ({
  body: finding.body,
  reviewed: finding.reviewed ?? null,
  sources: finding.sources,
  mark: markOf(finding),
  markedRound: finding.markedRound,
  responses: responsesOn(state, finding),
});

export const LINKED_RESPONSE_CHANGED_DURING_UPDATE = 'A linked response changed during the update';

/** A response withdrawn during an update may have cleared its own mark while the reply still used it (#328). */
function reassessedMark(finding: Finding, news: boolean, before: string | undefined, after: string) {
  const keepMark = finding.updated && news;
  if (keepMark) return {};
  const responsesChanged = before && before !== after;
  if (responsesChanged) {
    const current = new Set(after.split(' '));
    if (before.split(' ').some((response) => !current.has(response))) {
      return { updated: true, updatedWhy: LINKED_RESPONSE_CHANGED_DURING_UPDATE, updatedOn: undefined };
    }
  }
  return { updated: false, updatedWhy: '', updatedOn: undefined };
}

/** Keep the exact cited paragraphs from both versions (#2062). */
export function reassessmentAudit(before: Finding, after: Finding, cleared: Finding['reviewed']): AuditDraft[] {
  const subject = { recordId: before.id, dealId: before.dealId };
  const entries: AuditDraft[] = [{
    ...subject, kind: 'reassessed', from: before.body, to: after.body,
  }];
  if (cleared) entries.push({ ...subject, kind: 'unreviewed', from: cleared });
  return entries;
}

/** Reassessment puts the evidence it read first, keeping any unread concurrent attachments afterward (#2062). */
function reassessedSources(finding: Finding, observed: Source[] | undefined, fitted: Source[]) {
  const previous = new Set(observed?.map((source) => JSON.stringify(canonical(source))));
  const cited = new Set(fitted.map(docKey));
  const added = observed
    ? finding.sources.filter((source) => !previous.has(JSON.stringify(canonical(source)))) : [];
  const unread = added.filter((source) => !cited.has(docKey(source)));
  const fromCited = added.some((source) => cited.has(docKey(source))
    && markOf(finding) === JSON.stringify([true, `${source.doc} attached`, null]));
  return { sources: fitted.length ? [...fitted, ...unread] : finding.sources, unread, fromCited };
}


type Observation = z.infer<typeof ReassessmentStart>;

/** Never overwrite words or a review changed while the model was reading. */
export function reassessmentWorkChanged(finding: Finding, from?: Observation): boolean {
  if (!from) return false;
  return !sameEditValue(finding.body, from.body.map(canonicalCited))
    || !sameEditValue(finding.reviewed ?? null, from.reviewed ?? null);
}

function hasUnreadChanges(
  finding: Finding, from: Observation, responses: string, unread: Source[], fromCited: boolean,
): boolean {
  // Another check can leave the same display reason, or its mark can be followed by an attachment (#326).
  return finding.markedRound !== from.markedRound || (markOf(finding) !== from.mark && !fromCited)
    || unread.length > 0 || responses !== from.responses;
}

/** Prepare the new body, its evidence, and any review or mark affected by the update. */
export function reassessmentChanges(
  state: Pick<State, 'questions'>, finding: Finding, fitted: { body: string[]; sources: Source[] }, from?: Observation,
) {
  const body = citedParagraphsFromModel(fitted.body, fitted.sources.length);
  const reworded = !sameEditValue(finding.body, body);
  // A review is of the words that were read. Undo restores both if the words are replaced.
  const cleared = reworded ? finding.reviewed ?? null : null;
  const { sources, unread, fromCited } = reassessedSources(finding, from?.sources, fitted.sources);
  const responses = from ? responsesOn(state, finding) : '';
  const news = !!from && hasUnreadChanges(finding, from, responses, unread, fromCited);
  const mark = reassessedMark(finding, news, from?.responses, responses);
  return { body, sources, reworded, cleared, mark };
}
