// What a call that is asked again tells the model about why its last reply failed (retry.ts; #1665): the ids it named
// without being given them, or a text over the target for a cell. One per call, so a reason never reaches another call.
import type { Unusable } from './agentKit';
import { overlongText, OVER_TARGET_REASON } from './overlongText';

/** the reason a call's last reply failed, kept for its next try; `said` is what an `Unusable` answered */
/** `first`: a reason the call starts with, when an earlier try of the same question failed (agentTalk.ts) */
export function reasonedTries(first = '') {
  let reason = first;
  return {
    /** what the next try adds to its request: the reason the last reply failed, or nothing */
    get reason() {
      return reason;
    },
    /** the prompt of the next try: the input, with the reason the last reply failed when it gave one */
    prompted<T extends { prompt: string }>(input: T): T {
      return reason ? { ...input, prompt: `${input.prompt}${reason}` } : input;
    },
    /** whether the reply failed; the reason it gives replaces the last one, so an empty reply leaves none */
    failed(said: boolean | string, text?: string): boolean {
      const over = said && text !== undefined && overlongText(text) ? OVER_TARGET_REASON : '';
      reason = `${typeof said === 'string' ? said : ''}${over}`;
      return !!said;
    },
  };
}

/** what an `Unusable` says of a reply, or false when the call has none */
export const unusableSaid = async (unusable: Unusable | undefined, text: string) =>
  (unusable ? unusable(text) : false);
