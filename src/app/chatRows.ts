import { fail, notFound, ok, type Result } from '../domain/result';
import { wordStartMatcher } from '../domain/words';
import { pastConversations, type PastConversation } from './pastConversations';
import type { Scope } from './conversationScope';
import type { State } from './state';

type Home = { dealId: string } | 'home';

export interface ChatRow {
  number?: number;
  key: string;
  scope: Scope['kind'];
  dealId?: string;
  deal?: string;
  about?: string;
  title: string;
  preview: string;
  at: string;
  state: 'answering' | 'failed' | 'done';
}

function numbered(chats: PastConversation[], home: Home): Map<string, number> {
  const list = chats.filter(({ scope }) => home === 'home'
    ? scope.kind === 'all'
    : scope.kind === 'deal' && scope.dealId === home.dealId);
  list.sort((left, right) => left.firstAt.localeCompare(right.firstAt) || left.key.localeCompare(right.key));
  return new Map(list.map(({ key }, index) => [key, index + 1]));
}

export function chatNumbers(state: State, home: Home): Map<string, number> {
  return numbered(pastConversations(state), home);
}

export function chatRows(state: State, opts: { dealId?: string; allDeals: boolean; text?: string }): ChatRow[] {
  const chats = pastConversations(state);
  const numbers = numbered(chats, !opts.allDeals && opts.dealId ? { dealId: opts.dealId } : 'home');
  const matches = wordStartMatcher(opts.text?.trim().toLowerCase() ?? '');
  return chats.filter((chat) => (opts.allDeals || chat.dealId === opts.dealId)
    && matches(`${chat.title} ${chat.words}`)).map((chat) => {
    const { key, scope, dealId, about, title, preview, at } = chat;
    const number = numbers.get(key);
    return {
      key, scope: scope.kind, title, preview, at, state: chat.state === 'pending' ? 'answering' : chat.state,
      ...(number === undefined ? {} : { number }),
      ...(dealId ? { dealId, deal: state.deals[dealId].name } : {}),
      ...(about ? { about } : {}),
    };
  });
}

export function resolveChat(state: State, home: Home, wanted: string): Result<string> {
  const chats = pastConversations(state);
  if (/^\d+$/.test(wanted)) {
    const numbers = numbered(chats, home);
    for (const [key, number] of numbers) {
      if (number === Number(wanted)) return ok(key);
    }
    return fail(notFound(`There are ${numbers.size} numbered chats here. Pass a number from chats.`, wanted));
  }
  if (chats.some(({ key }) => key === wanted)) return ok(wanted);
  return fail(notFound('Chat not found. Pass a number or key from chats.', wanted));
}
