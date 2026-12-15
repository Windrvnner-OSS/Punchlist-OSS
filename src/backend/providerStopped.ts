/**
 * The text of an error for a reply the provider ended early (a refusal, a content filter, a cut-off, no answer).
 * Decision: No error is thrown away. The provider's own reason word, text and detail objects stay in the message,
 * as sent: `<what happened> (<reason>): <text> <details as JSON>`. Only a screen may tidy it.
 */
export function providerStopped(
  what: string, reason?: string, extra: { text?: string | null; details?: unknown } = {},
): string {
  const named = reason ? ` (${reason})` : '';
  const said = extra.text ? `: ${extra.text}` : '';
  const detail = extra.details === undefined || extra.details === null ? '' : ` ${JSON.stringify(extra.details)}`;
  return `${what}${named}${said}${detail}`;
}

/** a provider field as `name: <json>` for a reason slot, or nothing when the provider sent none */
export const namedJson = (name: string, value: unknown): string | undefined =>
  value === undefined ? undefined : `${name}: ${JSON.stringify(value)}`;
