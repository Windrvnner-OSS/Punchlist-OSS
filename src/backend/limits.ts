/**
 * How long a call to the model may be, both ways, and what a connector says when a call goes past it. A deployment may
 * cut a reply off, or refuse a request, at a limit the app cannot know in advance, so every connector reports both the
 * same way and the backend splits the work and asks again (decisions: Cut-off output).
 *
 * - A reply cut off at the output limit throws with `code: 'cutoff'`, and `text`, what came before the cut.
 * - A request refused as longer than the model takes throws with `code: 'toolong'`.
 */
import { control, SERVICE } from '../control';
export { cutOff, tooLong } from './modelError';

/** what a person is told when a reply stays cut off at the length limit, or a request stays too long, after the work was split, sent with fewer documents or asked for shorter */
export const TOO_LONG_REPLY = `The reply was longer than ${SERVICE} allows.`;   // the service named as the control file names it
export const TOO_LONG_ASK = `This was too long to send to ${SERVICE}.`;
// A failed call names the service, not the label for model-written content.
export const UNREAD_REPLY = `${SERVICE}’s reply could not be read`;
export const UNREACHED = `${SERVICE} could not be reached`;
export const CUT_ON_IT = `${SERVICE}’s reply on it was cut off at the length limit.`;
export const CUT_BEFORE_IT = `It was not checked: ${SERVICE}’s replies on the items before it were cut off`
  + ' at the length limit.';
export const UNUSABLE_ON_IT = `${SERVICE}’s reply on it could not be used.`;
export const isCutOff = (e: unknown) => (e as { code?: string } | null)?.code === 'cutoff';
export const isTooLong = (e: unknown) => (e as { code?: string } | null)?.code === 'toolong';

/**
 * About how many tokens a text holds, counted on the high side: a token is taken as `limits.charsPerToken` characters
 * (three; English prose averages about four), so that work sized by it fits. Only the text the app writes can be counted: documents are read
 * by the service, so a request too long for them is found out when it is refused.
 */
export const tokensOf = (text: string) => Math.ceil(text.length / control.limits.charsPerToken);

/** the most tokens one reply may hold, and one request may send: the control file's values, or less where a model allows less */
export function limitsOf(model?: { maxTokens?: number | null; contextLength?: number | null }): { output: number; input: number } {
  // a reply never takes more than half of a model's context, so a small model is left room for the request
  const output = Math.max(1, Math.min(control.limits.outputTokens, positive(model?.maxTokens) ?? Infinity, Math.floor((positive(model?.contextLength) ?? Infinity) / 2)));
  const input = Math.min(control.limits.inputTokens, (positive(model?.contextLength) ?? Infinity) - output);
  return { output, input: Math.max(1, input) };
}
const positive = (n: number | null | undefined) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined);

/**
 * How much of each draft's tracked-change list a request lists: all of it at first, then half for each refusal as too
 * long, the rest counted, until none is listed, before any document is left out (#1381). `listed` is how many passages
 * the last request listed. A request with other documents is a new one, with a share of its own (`withFewerChanges`),
 * as is the next round of an answer's read that halves its documents, or leaves one out, after a refusal as too long
 * with no changes left to list. One that sends fewer, because a document could not be opened on this PC, keeps its
 * share.
 */
export type ChangeShare = { halvings: number; listed: number };
const allChanges = (): ChangeShare => ({ halvings: 0, listed: 0 });
/**
 * `run` again with half as many changes listed after each refusal as too long, while the last request listed any: the
 * one way every request with a draft meets that refusal before a document is left out (#1381)
 */
export async function withFewerChanges<T>(run: (share: ChangeShare) => Promise<T>): Promise<T> {
  const share = allChanges();
  for (;;) {
    try {
      return await run(share);
    } catch (e) {
      if (!isTooLong(e) || !share.listed) {
        throw e;
      }
      share.halvings++;
    }
  }
}
