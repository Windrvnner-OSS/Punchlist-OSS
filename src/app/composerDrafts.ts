import { convKey, type Scope } from './conversationScope';
import { isText, keptDrafts } from './keptText';
import { initializeRefusedCommands } from './refusedCommands';

/** A new conversation's id. */
export const newConv = () => 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

let drafts: { text: Map<string, string>; next: Map<string, string> } | undefined;
export const composerDrafts = () => drafts ??= {
  text: keptDrafts('composer', isText),
  next: keptDrafts('next-conversation', isText),
};

/** Load both maps before recovery can move saved drafts and their conversation slots to a copy. */
export function initializeComposerDrafts() {
  composerDrafts();
  initializeRefusedCommands();
}

/** The ask box's next conversation is kept with its draft. Within a conversation, keep using that scope. */
export function composerScope(given: Scope, launching: boolean): { scope: Scope; launchSlot?: string } {
  const launchSlot = launching ? launchSlotOf(given) : undefined;
  if (!launchSlot || (given.kind !== 'all' && given.kind !== 'deal')) return { scope: given };
  const { next } = composerDrafts();
  const conv = next.get(launchSlot) ?? newConv();
  if (!next.has(launchSlot)) next.set(launchSlot, conv);
  const scope: Scope = given.kind === 'all' ? { kind: 'all', conv } : { kind: 'deal', dealId: given.dealId, conv };
  return { scope, launchSlot };
}

const composerVersions = new WeakMap<Map<string, string>, Map<string, object>>();

export const composerVersion = (key: string) => composerVersions.get(composerDrafts().text)?.get(key);

export const composerText = (key: string) => composerDrafts().text.get(key) ?? '';
export function setComposerText(key: string, text: string) {
  const kept = composerDrafts().text;
  const versions = composerVersions.get(kept) ?? new Map<string, object>();
  composerVersions.set(kept, versions);
  versions.set(key, {});
  if (text) kept.set(key, text);
  else kept.delete(key);
}

export function launchSlotOf(scope: Scope) {
  if (scope.kind === 'all') return 'all';
  if (scope.kind === 'deal') return convKey({ kind: 'deal', dealId: scope.dealId });
}
