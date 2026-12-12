// What a call that is asked again tells the model about why its last reply failed (retry.ts; #1665): the ids it named
// without being given them, or a text over the target for a cell. One per call, so a reason never reaches another call.
import type { Unusable } from './agentKit';
import { expected } from '../domain/errors';
import {
  FOLDER_TEXT_FIELDS, InvalidTextList, MODEL_TEXT_FIELDS, RISK_TITLE_FIELD, invalidTextMember, isObject, readJson, word,
} from './lenient';
import { isUnitList } from './citationUnits';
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

const textFields = new Set<string>(MODEL_TEXT_FIELDS);

export function unusableTextLists(reply: unknown, kind?: string): boolean {
  return scanTextLists(reply, undefined, kind === 'memoGroups' ? 'memo' : undefined);
}

function scanTextLists(reply: unknown, parent?: string, scope?: 'memo' | 'riskRows'): boolean {
  if (Array.isArray(reply)) return reply.some((row) => scanTextLists(row, parent, scope));
  if (!isObject(reply)) return false;
  const tool = word(reply.tool);
  if (tool === 'folder' || tool === 'open_folder') {
    if (FOLDER_TEXT_FIELDS.some((field) => invalidTextMember(reply[field]))) return true;
  }
  return Object.entries(reply).some(([field, value]) => {
    // The memo keeps usable risk groups. Its row reader validates and logs rejected titles.
    if (scope === 'riskRows' && field === RISK_TITLE_FIELD) return false;
    if (textFields.has(field) || (parent === 'risks' && field === RISK_TITLE_FIELD)) {
      return invalidTextMember(value) !== 0 && !isUnitList(field, value);
    }
    return scanTextLists(value, field, scope === 'memo' && field === 'risks' ? 'riskRows' : undefined);
  });
}

/* Validate the same selected reply that the caller projects into its records. */
export async function unusableSaid(
  unusable: Unusable | undefined, text: string, keys: string[] = [],
  { kind, reply = readJson(text, keys) }: { kind?: string; reply?: Record<string, unknown> | null } = {},
) {
  // #2248: Range input errors are returned by the range reader, even if they contain prose field names.
  const answer = keys.includes('ranges') && isObject(reply)
    ? Object.fromEntries(Object.entries(reply).filter(([key]) => key !== 'ranges')) : reply;
  if (unusableTextLists(answer, kind)) return true;
  try {
    return unusable ? await unusable(text, reply) : false;
  } catch (error) {
    expected(error, InvalidTextList);
    return `\n${(error as InvalidTextList).message}`;
  }
}
