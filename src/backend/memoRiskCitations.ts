import { control } from '../control';
import { keepsPlaces, splitCited } from '../domain/cite';
import type { RiskGroup } from '../domain/memo';
import { withoutMemoMarks } from './aiCitationReplies';
import type { Cited, Sent } from './agentKit';
import { PARAGRAPH_SEAM, prose } from './lenient';
import { memoWriteUp } from './memoReplies';
import { unid } from './memoStages';
import type { confirming } from './quoteCheck';
import { fittedRead, type ReadAgain } from './reassessReads';

export const MEMO_RISK_SHAPE = '{"paragraphs": ["one paragraph per string, with [^n] or [^absent]"], "sources": [...]}';

/** Count paragraph breaks inside strings, including the separator used to fit citations across paragraphs (#659). */
function memoRiskParagraphs(value: unknown): string[] {
  return prose(value).flatMap((paragraph) => paragraph.split(/\r?\n[^\S\r\n]*\r?\n|\u0000/))
    .filter((paragraph) => paragraph.trim());
}

/** Characters the memo file cannot carry; the document builder would drop or choke on them (#659, #806). */
const UNWRITABLE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/;
const hasUnwritableText = (paragraphs: string[]) => UNWRITABLE_TEXT.test(paragraphs.join(' '));

/** Whether a write-up is within two paragraphs and the word target. Only a retry hangs on this (#806). */
function memoRiskFits(paragraphs: string[], ids: Set<string>): boolean {
  if (!paragraphs.length || paragraphs.length > 2) return false;
  if (hasUnwritableText(paragraphs)) return false;
  const prose = paragraphs.map((paragraph) => withoutMemoMarks(unid(paragraph, ids))).join(' ');
  const words = prose.match(/\S+/g) ?? [];
  return words.length > 0 && words.length <= control.memo.riskWords;
}

/**
 * A write-up is kept as the model gave it, however long, unless it is empty or has characters the memo file cannot
 * carry (never altered: the findings' own words stand instead) (#806). The prompt is the only guard against advice.
 */
function memoRiskKept(reply: Record<string, unknown>): boolean {
  const paragraphs = memoRiskParagraphs(memoWriteUp(reply)?.paragraphs);
  return paragraphs.length > 0 && !hasUnwritableText(paragraphs);
}

/** #810: a source in the list isn't evidence unless the fitted prose actually cites it. */
export async function fitMemoRisk(
  group: RiskGroup, { reply, sent }: { reply: Record<string, unknown>; sent: Sent[] },
  ids: Set<string>, fit: ReturnType<typeof confirming>, keep: (why: string) => void,
): Promise<RiskGroup> {
  if (!sent.length) return group;
  if (!memoRiskKept(reply)) {
    keep('The write-up was empty or could not be written to the memo.');
    return group;
  }
  const paragraphs = writtenMemoRisk(reply, ids);
  const out = await fit(
    paragraphs.join(PARAGRAPH_SEAM), reply.sources as Cited[], sent, { once: true, keepInvalid: true },
  );
  if (!splitCited(out.text, out.sources.length).some((piece) => piece.absent || piece.refs.length)) {
    keep('No citation in the write-up could be placed.');
    return group;
  }
  return { ...group, body: out.text.split(PARAGRAPH_SEAM).filter((p) => p.trim()), sources: out.sources };
}

/** A citation correction keeps each memo paragraph's placed evidence. */
export function completeMemoRisk(
  ids: Set<string>, fit: Parameters<typeof fittedRead>[3],
): NonNullable<ReadAgain['complete']> {
  const fitted = (reply: Record<string, unknown>, sent: Sent[]) =>
    fittedRead(writtenMemoRisk(reply, ids), reply, sent, fit);
  return (original, corrected, sent) => keepsPlaces(fitted(original, sent), fitted(corrected, sent));
}

/** The memo paragraphs that remain after removing bare parenthetical finding references. */
function writtenMemoRisk(reply: Record<string, unknown>, ids: Set<string>): string[] {
  return memoRiskParagraphs(reply.paragraphs).map((p) => unid(p, ids)).filter((p) => p.trim());
}

/** Send unusable write-ups through the document reader's retry policy (#659). */
export function memoRiskReadOptions(escalate: string, ids: Set<string>, fit: Parameters<typeof fittedRead>[3]) {
  const usable = (reply: Record<string, unknown>) => memoRiskFits(memoRiskParagraphs(reply.paragraphs), ids);
  const wrong = 'it is empty, has characters a document cannot hold, or is longer than '
    + `two paragraphs and ${control.memo.riskWords} words: shorten it to fit`;
  return {
    escalate, usable, wrong, retrySharedModel: true, complete: completeMemoRisk(ids, fit),
    cited: (reply: Record<string, unknown>) => memoRiskParagraphs(reply.paragraphs),
  };
}
