import { ownFilesId } from '../domain/model';
import type { State } from './state';

/**
 * A conversation about a deal, or across deals, has its own id (`conv`): each question asked from a deal page's ask
 * box or from Home starts a new one, and its follow-ups continue it. A deal's first conversation, from before there
 * were several, has none. A finding or a question has one conversation, about it.
 */
export type Scope =
  | { kind: 'all'; conv?: string }
  | { kind: 'deal'; dealId: string; conv?: string }
  | { kind: 'finding'; dealId: string; findingId: string }
  | { kind: 'question'; dealId: string; questionId: string };

/** The scope a stored conversation is about, from its key; null for a key this version does not know. */
export function scopeOfKey(key: string): Scope | null {
  if (key === 'all') return { kind: 'all' };
  const across = /^all:(c[0-9a-z]{4,24})$/.exec(key);
  if (across) return { kind: 'all', conv: across[1] };
  const deal = /^deal:(d_[0-9A-Z]{26})(?::(c[0-9a-z]{4,24}))?$/.exec(key);
  if (deal) return deal[2] ? { kind: 'deal', dealId: deal[1], conv: deal[2] } : { kind: 'deal', dealId: deal[1] };
  const finding = /^f:(d_[0-9A-Z]{26}):(f_[0-9A-Z]{26})$/.exec(key);
  if (finding) return { kind: 'finding', dealId: finding[1], findingId: finding[2] };
  const question = /^q:(d_[0-9A-Z]{26}):(q_[0-9A-Z]{26})$/.exec(key);
  if (question) return { kind: 'question', dealId: question[1], questionId: question[2] };
  return null;
}

/** The deal a conversation is about; none for one across every deal. */
export const dealIdOf = (scope: Scope) => (scope.kind === 'all' ? undefined : scope.dealId);

/** Whether what a conversation is about is still there, or its deal has yet to load. */
export function scopeValid(state: State, scope: Scope): boolean | 'loading' {
  if (scope.kind === 'all') return true;
  if (!Object.hasOwn(state.deals, scope.dealId)) return false;
  if (scope.kind === 'deal') return true;
  const load = state.dealLoad[scope.dealId];
  if (load !== 'loaded') return load === 'failed' ? false : 'loading';
  if (scope.kind === 'finding') return state.findings[scope.findingId]?.dealId === scope.dealId;
  return state.questions[scope.questionId]?.dealId === scope.dealId;
}

export function convKey(scope: Scope): string {
  switch (scope.kind) {
    case 'all': return scope.conv ? `all:${scope.conv}` : 'all';
    case 'deal': return scope.conv ? `deal:${scope.dealId}:${scope.conv}` : `deal:${scope.dealId}`;
    case 'finding': return `f:${scope.dealId}:${scope.findingId}`;
    case 'question': return `q:${scope.dealId}:${scope.questionId}`;
  }
}

export function scopeHash(scope: Scope): string {
  switch (scope.kind) {
    case 'all': return scope.conv ? `chat-${scope.conv}` : 'chat';
    case 'deal': return scope.conv ? `chat-${scope.dealId}-${scope.conv}` : `chat-${scope.dealId}`;
    case 'finding': return `finding-${scope.dealId}-${scope.findingId}`;
    case 'question': return `q-${scope.dealId}-${scope.questionId}`;
  }
}

/** Where a conversation's files go: its deal, or on Home the person's own files; null when nobody is signed in. */
export function filesDealOf(state: State, scope: Scope): string | null {
  if (scope.kind !== 'all') return scope.dealId;
  return state.user ? ownFilesId(state.user.name) : null;
}


export const newConv = () => 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
