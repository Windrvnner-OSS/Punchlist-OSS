// What a call that is asked again tells the model about why its last reply failed (retry.ts; #1665): the ids it named
// without being given them, or a text over the target for a cell. One per call, so a reason never reaches another call.
import type { Unusable } from './agentKit';
import { invalidTextMember, isObject, readJson } from './lenient';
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

// Fields read by strings/prose. Identifiers, citations and record lists have their own decoders.
const textFields = new Set([
  'affected', 'body', 'dropped', 'keywords', 'need', 'notes', 'paragraphs', 'query', 'text', 'why',
]);
const folderFields = ['folder', 'path', 'name', 'lookFor', 'lookfor', 'query', 'focus'];

export function unusableTextLists(reply: unknown, parent?: string): boolean {
  if (Array.isArray(reply)) return reply.some((row) => unusableTextLists(row, parent));
  if (!isObject(reply)) return false;
  const tool = reply.tool ?? reply.name;
  if (tool === 'folder' || tool === 'open_folder') {
    const fields = isObject(reply.args) ? reply.args : reply;
    if (folderFields.some((field) => invalidTextMember(fields[field]))) return true;
  }
  return Object.entries(reply).some(([field, value]) => {
    if (textFields.has(field) || (parent === 'risks' && field === 'title')) return invalidTextMember(value) !== 0;
    return unusableTextLists(value, field);
  });
}

/** Validate shared text fields before a caller projects a reply into its own records. */
export const unusableSaid = async (unusable: Unusable | undefined, text: string, keys: string[] = []) =>
  unusableTextLists(readJson(text, keys)) || (unusable ? unusable(text) : false);
