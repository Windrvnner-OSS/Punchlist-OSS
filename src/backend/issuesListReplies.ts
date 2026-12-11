import { errorText } from '../domain/result';
import type { Ask } from './agentKit';
import { issuesListPairsPrompt } from './fencedPrompts';
import { int, readJson } from './lenient';
import { causeOf, unreadBecause } from './aiFailure';
import { isCutOff } from './limits';
import type { PartReply } from './parts';

type IssueAsk = Pick<Ask, 'model' | 'prompt' | 'files' | 'preparation' | 'unusable' | 'why'> & { strict?: boolean };
type AskJson = (input: IssueAsk, keys: string[]) => Promise<Record<string, unknown> | null>;
type IssueArrayField = 'points' | 'same';
type IssueCutoff = { text?: string; partial?: Record<string, unknown> | null };
export type SortedIssuePoint = { p?: unknown; workstream?: unknown; same?: unknown };
export type PairPart = { a: string; b: string };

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

function pairReply(reply: unknown[], pairCount: number, cut: boolean): PartReply<boolean> {
  const yes = new Set(reply.map(int));
  const got = new Map<number, boolean>();
  const pending: number[] = [];
  // An unmentioned pair is a negative only in a complete reply.
  for (let index = 0; index < pairCount; index++) {
    if (yes.has(index + 1)) got.set(index, true);
    else if (cut) pending.push(index);
    else got.set(index, false);
  }
  return cut ? { got, cut: pending } : { got };
}

/** Read the three issues-list reply shapes through the caller's shared JSON retry policy (#1887). */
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

  async function askIssueSort(
    input: IssueAsk, unusable: (text: string) => boolean | string,
  ): Promise<SortedIssuePoint[]> {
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
      if (!said && points.length > 0) return points;
      const detail = errorText(error);
      const why = typeof said === 'string' ? `${detail}: ${said}` : detail;
      kept((error as IssueCutoff).text ?? prefix, why, input.model);
      return [];
    }
  }

  async function askIssuePairs(part: PairPart[], model: string): Promise<PartReply<boolean>> {
    // A pair is not a saved record, so the pairs are numbered per prompt (#1162).
    const prompt = issuesListPairsPrompt(part);
    try {
      const reply = await askIssueArray<unknown>({ model, prompt }, 'same');
      return pairReply(reply, part.length, false);
    } catch (error) {
      if (!isCutOff(error)) throw error;
      const reply = cutIssueArray((error as IssueCutoff).partial, 'same');
      return pairReply(reply, part.length, true);
    }
  }

  return { askIssueArray, askIssueSort, askIssuePairs };
}
