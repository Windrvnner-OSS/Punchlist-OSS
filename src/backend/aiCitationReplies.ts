import { failureText } from '../domain/result';
import { keepsPlaces, stripMarkers } from '../domain/cite';
import type { Source } from '../domain/model';
import type { DraftReply } from '../ports';
import type { Cited, FitAnswer, FitOptions, Sent } from './agentKit';
import type { Alike } from './aiRecordProjections';
import { renderUnits, replyUnits, unitParagraphs } from './citationUnits';
import { draftOverTarget, withoutDraftCredits } from './draftReply';
import { replaceFindingLinks } from './findingLinks';
import { list as listOf, PARAGRAPH_SEAM, modelProse, prose, word } from './lenient';
import type { Seen } from './ownReads';
import type { presentCitations } from './presentCitations';
import {
  answerProblem, checkPassageCitations, completePassages, type CheckedSources, type CitationCheck,
} from './quoteCheck';
import { notGivenNote, unshownIdsReason } from './recordIds';
import type { ReadAgain } from './reassessReads';

type MainSource = (sent: Sent[], source: Source) => boolean;
type ConfirmedFit = ReturnType<typeof presentCitations>;

/** Remove citation and absence markers, then unwrap the memo's finding links. */
export const withoutMemoMarks = (text: string) =>
  replaceFindingLinks(stripMarkers(text), (phrase) => phrase);

/** Strip citations and links to absent findings from the deal brief. */
export function briefProse(
  reply: { paragraphs?: unknown } | null, ids: Set<string>, unid: (text: string, ids: Set<string>) => string,
) {
  return modelProse(reply, 'paragraphs')
    .flatMap((p) => p.split(/\n\s*\n/)).filter((p) => p.trim())
    // a link to a finding that is not there becomes plain words
    .map((p) =>
      stripMarkers(replaceFindingLinks(p, (phrase, id) =>
        ids.has(id.trim()) ? `{${phrase}|${id.trim()}}` : phrase,
      )),
    )
    // an id written outside a link is never shown
    .map((p) => unid(p, ids));
}

/** The distinct earlier responses the reply names, in reply order. */
function reusedResponses(reply: Record<string, unknown>, earlier: Alike[]): Alike[] {
  return [...new Set(listOf(reply.reused).map((x) => String(x).trim()))]
    .map((id) => earlier.find((q) => q.id === id))
    .filter((q): q is Alike => !!q);
}

/** Strip credits before fitting, while the units still refer to the original source list (#286). */
function draftOwnInput(reply: Record<string, unknown>, credited: string[]) {
  const parsed = replyUnits(reply, 'text');
  const own = withoutDraftCredits({
    units: parsed.ok ? parsed.value : [],
    sources: listOf(reply.sources) as Cited[],
  }, credited);
  return { text: renderUnits(own.units, PARAGRAPH_SEAM), sources: own.sources };
}

/** A draft correction keeps its own paragraphs' places and the earlier responses it reused. */
export function completeDraft(
  fit: FitAnswer, mainIn: MainSource, earlier: Alike[],
): NonNullable<ReadAgain['complete']> {
  const ids = earlier.map((response) => response.id);
  const fitted = (reply: Record<string, unknown>, sent: Sent[]) => {
    const input = draftOwnInput(reply, ids);
    const out = fit(input.text, input.sources, sent, { keepInvalid: true });
    const { text, sources } = out.sources.some((source) => mainIn(sent, source)) ? out : { text: '', sources: [] };
    return { paragraphs: prose(text.split(PARAGRAPH_SEAM)), sources };
  };
  return (original, corrected, sent) => {
    const reused = reusedResponses(corrected, earlier);
    return reusedResponses(original, earlier).every((was) => reused.includes(was))
      && keepsPlaces(fitted(original, sent), fitted(corrected, sent));
  };
}

/** how an earlier response is credited when a draft reuses it */
const asAnswered = (q: Alike) => `As answered ${q.by ? `to ${q.by} ` : ''}(Q${q.n})`;

/**
 * A draft from what the model read: the earlier responses it chose go in word for word, each credited (nothing is
 * added to another party's answer, or turned round), then what the documents add as the model wrote it, with any
 * credit of its own taken out, so a difference between the two stays in sight.
 */
export async function draftedResponse(
  fitConfirmed: ConfirmedFit, mainIn: MainSource,
  read: { reply: Record<string, unknown>; sent: Sent[] }, earlier: Alike[],
): Promise<DraftReply> {
  const { reply, sent } = read;
  const none = { status: 'none' as const, text: '', sources: [] };
  const input = draftOwnInput(reply, earlier.map((response) => response.id));
  const out = await fitConfirmed(input.text, input.sources, sent, { keepInvalid: true });
  // in the order the model named them; a reply escalated past its retry may still name one never shown: not reused
  const reused = reusedResponses(reply, earlier);
  if (word(reply.status) !== 'found') return none;
  const quoted = reused.map((q) => `${asAnswered(q)}: ${q.response}`);
  const text = out.sources.some((source) => mainIn(sent, source)) ? out.text.replaceAll(PARAGRAPH_SEAM, '\n\n') : '';
  const own = text.charAt(0).toUpperCase() + text.slice(1);
  if (!quoted.length && !own) return none;
  const quotation = quoted.join('\n\n');
  return {
    status: 'found',
    text: own,
    ...(quotation ? { quotation } : {}),
    sources: own ? out.sources : [],
  };
}

/** Check the fitted citations in a model reply before accepting it. */
export function readCitationProblem(
  fitConfirmed: ConfirmedFit,
  key: string, sent: Sent[], options: FitOptions,
) {
  return async (reply: Record<string, unknown>) => {
    if (key === 'text' && word(reply.status) === 'none') return null;
    const parsed = replyUnits(reply, key);
    if (!parsed.ok) return failureText(parsed.error);
    const fitted = await fitConfirmed('', reply.sources as Cited[], sent, options);
    return answerProblem(reply, key, fitted);
  };
}

/**
 * A draft's reply that can be used: its text fits one Excel cell, and it names only earlier responses it was shown,
 * in "reused" and in "text"; one that names another question id is a failed reply, asked again (#1105)
 */
export function draftCheck(
  earlier: Alike[], escalate: string, cells: string, complete: NonNullable<ReadAgain['complete']>,
) {
  const ids = earlier.map((q) => q.id);
  // as written, so the retry quotes what the reply said; one with only edge spaces around a shown id is that id
  const unshownReused = (reply: Record<string, unknown>) =>
    listOf(reply.reused).filter((x) => !ids.includes(String(x).trim()));
  const reusedShown = (reply: Record<string, unknown>) => unshownReused(reply).length === 0;
  const usable = (reply: Record<string, unknown>) =>
    !draftOverTarget(unitParagraphs(reply, 'text'), listOf(reply.sources).length) && reusedShown(reply);
  const wrong = (reply: Record<string, unknown>) => `"text" must be under ${cells} characters, `
    + 'and "reused" may name only the earlier responses above, by the ids on the lines that open and close each'
    + `${notGivenNote(unshownReused(reply))}: put it right`;
  const unusable = (text: string) => unshownIdsReason(text, ids);
  return {
    escalate, usable, wrong: (reply: Record<string, unknown>) => {
      const parsed = replyUnits(reply, 'text');
      return word(reply.status) === 'found' && !parsed.ok ? failureText(parsed.error) : wrong(reply);
    }, shown: ids, unusable, complete,
    cited: 'text' as const,
  };
}

/** Check search citations and require any correction to keep the passages' placed sources. */
export function searchCitationChecks(fitConfirmed: ConfirmedFit, sent: Sent[], withDeal: boolean) {
  const fitted = (reply: Record<string, unknown>) =>
    fitConfirmed(unitParagraphs(reply, 'text').join(PARAGRAPH_SEAM), reply.sources as Cited[], sent, { withDeal });
  const citations: CitationCheck = async (reply) => checkPassageCitations(reply, await fitted(reply));
  return { citations, complete: completePassages(fitted) };
}

/** Send back checklist citation errors while keeping a readable item for a failed correction. */
export function checkCitations(
  reply: Record<string, unknown> | null, fitted: CheckedSources, fix: boolean,
  item: Extract<Seen, { kind: 'ok' | 'finding' }>, weak: Extract<Seen, { kind: 'weak' }>,
): Seen {
  const problem = fix && answerProblem(reply, 'body', fitted);
  return problem ? { ...weak, why: problem, beforeCorrection: item } : item;
}
