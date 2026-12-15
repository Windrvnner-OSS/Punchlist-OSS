import { reviewedCall } from './callTrace';
import { errorText, fail } from '../domain/result';
import type { Ask } from './agentKit';
import { readJson } from './lenient';
import { causeOf, rejectedReply, unreadBecause } from './aiFailure';
import { isCutOff, UNREAD_REPLY } from './limits';
import { noted } from '../ports/errorNotes';
import { stoppedNow } from './stopped';

type IssueAsk = Pick<Ask, 'model' | 'prompt' | 'files' | 'preparation' | 'unusable' | 'why'> & { strict?: boolean };
type AskJson = (input: IssueAsk, keys: string[]) => Promise<Record<string, unknown> | null>;
type IssueArrayField = 'points';
type IssueCutoff = { text?: string; partial?: Record<string, unknown> | null };
export type SortedIssuePoint = { p?: unknown; title?: unknown; workstream?: unknown; same?: unknown };

function issueArray<Row>(
  reply: Record<string, unknown> | null | undefined, field: IssueArrayField,
): Row[] | undefined {
  const rows = reply?.[field];
  return Array.isArray(rows) ? rows : undefined;
}

/** The last entry of a cut-off reply may itself be cut short (#1162). */
function cutIssueArray<Row>(
  partial: Record<string, unknown> | null | undefined, field: IssueArrayField,
): Row[] {
  return issueArray<Row>(partial, field)?.slice(0, -1) ?? [];
}

/** Read the issues-list reply shapes through the caller's shared JSON retry policy (#1887). */
export function issuesListReplies(
  askJson: AskJson, kept: (reply: string, said: boolean | string, model: string) => void,
) {
  async function askIssueArray<Row>(input: IssueAsk, field: IssueArrayField): Promise<Row[]> {
    const unusable = (text: string) => !issueArray(readJson(text, [field]), field) || input.unusable?.(text) || false;
    const why: { error?: Error } = {};
    const reply = await askJson({ ...input, unusable, strict: true, why }, [field]);
    const rows = issueArray<Row>(reply, field);
    // a reply refused or unreadable says so, with the provider and model; only a missing list gets these words
    if (!rows) throw unreadBecause(why.error ? causeOf(why.error) : `The reply had no usable "${field}" list.`);
    return rows;
  }

  const askIssueSort = reviewedCall(async (
    input: IssueAsk, unusable: (text: string) => boolean | string,
  ): Promise<SortedIssuePoint[]> => {
    try {
      return await askIssueArray<SortedIssuePoint>({ ...input, unusable }, 'points');
    } catch (error) {
      if (!isCutOff(error)) throw error;
      const text = (error as IssueCutoff).text ?? '';
      const partial = readJson(text, ['points'], { tailFirst: true });
      const points = cutIssueArray<SortedIssuePoint>(partial, 'points');
      // A shown-ID check applies to the whole retained prefix, just as it does to a complete reply (#1162).
      const prefix = JSON.stringify({ points });
      const said = unusable(prefix);
      if (!said && points.length > 0) {
        noted(error, 'a cut-off issues-list sorting reply, whose points before the cut were kept');
        return points;
      }
      const detail = errorText(error);
      const why = typeof said === 'string' ? `${detail}: ${said}` : detail;
      kept((error as IssueCutoff).text ?? prefix, why, input.model);
      return [];
    }
  });

  return { askIssueArray, askIssueSort };
}

/** Keep an admission stop distinct from an incomplete model reply (#1996). */
export function incompleteIssuesList(untitled?: Error, left = true) {
  const gap = 'Points of the list were left out of the replies, even when asked about a few at a time.';
  const cause = [untitled && causeOf(untitled), left && gap].filter(Boolean).join(' ');
  return stoppedNow() ?? fail({ kind: 'failed', message: UNREAD_REPLY, cause });
}

/**
 * The failure for points whose replies never gave a title, tagged with the provider and model id, naming them by the
 * list's own numbers and holding the last reply rows; undefined when none lacks one (a failure keeps its reason).
 */
export function untitledPoints(model: string, numbers: Map<number, string>, rows: Map<number, string>) {
  if (!rows.size) return undefined;
  const named = [...rows.keys()].sort((a, b) => a - b).map((k) => numbers.get(k) ?? String(k + 1)).join(', ');
  return rejectedReply(model, [...rows.values()].join('\n'), false, `No title came back for point ${named}.`);
}
