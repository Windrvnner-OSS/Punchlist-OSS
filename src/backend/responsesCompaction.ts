/**
 * A chat's earlier messages on the Responses API, and the server's own compaction of them, as OpenAI and Azure
 * document it (https://developers.openai.com/api/docs/guides/compaction.md): `context_management` with
 * `compact_threshold` on `POST /responses`.
 */
import { asData } from './documentData';
import type { Earlier } from './service';

export function compactionField(threshold: number) {
  return { context_management: [{ type: 'compaction' as const, compact_threshold: threshold }] };
}

/** The earlier chat as input messages; the model's replies are fenced as data, the person's own words are not. */
export function seededInput(earlier: Earlier): { role: 'user' | 'assistant'; content: string }[] {
  return earlier.map(({ role, text }) => role === 'me'
    ? { role: 'user', content: text }
    : { role: 'assistant', content: asData(text) });
}

/**
 * What a turn adds to a Responses request for the chat's earlier messages: a new conversation opens with the system
 * prompt and the earlier chat; every request names the threshold its conversation began with, since the server
 * compacts only where it is asked to. `known`: the threshold of each conversation, by its last response's id.
 */
export function responsesChat(
  input: { system?: string; earlier?: Earlier; compactAt?: number }, last: string | undefined,
  known: ReadonlyMap<string, number>,
): { opening: { role: string; content: string }[]; threshold: number | undefined } {
  if (last) return { opening: [], threshold: known.get(last) };
  const system = input.system ? [{ role: 'system', content: input.system }] : [];
  const threshold = input.earlier?.length ? input.compactAt : undefined;
  return { opening: [...system, ...(input.earlier ? seededInput(input.earlier) : [])], threshold };
}
