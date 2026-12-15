import type { Ask, Unusable } from './agentKit';
import { KEY_INFORMATION } from './keyInformation';
import { readJson, list } from './lenient';
import { unusableSaid, unusableTextLists } from './retryReason';

type KeepRejection = (what: string, kind: string, model: string, reply: string, said: boolean | string) => void;

/** Read the selected JSON only if the caller and the text-list checks can use it (#1105). */
export async function usableJson(text: string, keys: string[], { kind, unusable }: Pick<Ask, 'kind' | 'unusable'>) {
  const reply = readJson(text, keys, { namedFields: kind === KEY_INFORMATION });
  const said = await unusableSaid(unusable, text, keys, { kind, reply });
  if (said) return { got: null, unusable: said };
  return { got: reply, unusable: false as const };
}

/**
 * Complete checklist rows before a cut must satisfy the same checks as a whole reply.
 * Keep the refused reply with the reason for refusal (#1162).
 */
export function cutRowsRefused(
  unusable: (text: string) => boolean | string, rows: unknown[], cutText: string | undefined,
  kind: string, model: string, keep: KeepRejection,
): boolean {
  const prefix = JSON.stringify({ items: rows });
  const said = unusableTextLists({ items: rows }) || unusable(prefix);
  if (said) keep('rejected reply (cut off)', kind, model, cutText ?? prefix, said);
  return !!said;
}

export function samePairsBeforeCut(error: unknown, model: string, keep: KeepRejection): unknown[] {
  const { text, partial } = error as { text?: string; partial?: { pairs?: unknown } | null };
  const pairs = list(partial?.pairs).slice(0, -1);
  if (!unusableTextLists({ pairs })) return pairs;
  keep('rejected reply (cut off)', 'sameMeaning', model, text ?? JSON.stringify({ pairs }), true);
  return [];
}

export async function affectedBeforeCut(reply: { affected?: unknown }, cut: boolean, unusable: Unusable) {
  const pairs = list(reply.affected);
  const whole = { affected: cut ? pairs.slice(0, -1) : pairs };
  const prefix = JSON.stringify(whole);
  const said = cut && (unusableTextLists(whole) || await unusable(prefix, whole));
  return { whole, prefix, said };
}

/** Impact is complete if the reply was cut while writing the descriptions that follow it (#1442). */
export function combinedAffectsLists(
  reply: { descriptions?: unknown; affected?: unknown }, cut: boolean, model: string,
  arrived: string | undefined, impactText: string | undefined, keep: KeepRejection,
) {
  const described = list(reply.descriptions);
  const descriptions = cut ? described.slice(0, -1) : described;
  const impactCut = cut && !('descriptions' in reply);
  const pairs = list(reply.affected);
  const affected = impactCut ? pairs.slice(0, -1) : pairs;
  const invalidImpact = unusableTextLists({ affected });
  if (!invalidImpact && !unusableTextLists({ descriptions })) return { descriptions, affected, impactCut };
  keep('rejected reply', 'affects', model, (invalidImpact ? impactText : arrived) ?? JSON.stringify(reply), true);
  return undefined;
}
