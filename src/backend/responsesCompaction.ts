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

/** What a new conversation opens with: the system prompt and the earlier chat; a carried-on one adds nothing. */
export function responsesOpening(
  input: { system?: string; earlier?: Earlier }, last: string | undefined,
): { role: string; content: string }[] {
  if (last) return [];
  const system = input.system ? [{ role: 'system', content: input.system }] : [];
  return [...system, ...(input.earlier ? seededInput(input.earlier) : [])];
}
