/**
 * An action the model offers under its answer (#1054): opening a deal's page, or the Add All
 * Unresolved preview, or logging a question it drafted. The model only proposes; code checks the proposal against the
 * deals and the conversation, and nothing runs until a person makes a separate request.
 */
import type { Scope } from './conversations';
import { type State, myDeals } from './state';
import { dealsNamed } from './dealUi';
import { ANSWER_OFFER_PAGES, type AnswerOffer, type AnswerOfferPage } from '../ports/conversations';

/** The answer tool's `offer`, as the model gave it: nothing in it is trusted until `checkedOffer`. */
export interface RawOffer { action?: unknown; deal?: unknown; page?: unknown; question?: unknown }

/**
 * The deal a name names: the one whose name is exactly that, as the model gave it. Nothing is folded or stripped, so
 * "Harbor" and "Harbor's" are two names. Two deals of one name leave none, as the name alone can't say which (#1054).
 */
function dealByName<T extends { name: string }>(deals: T[], named: string): T | undefined {
  const matches = dealsNamed(deals, named);
  return matches.length === 1 ? matches[0] : undefined;
}

const isPage = (page: unknown): page is AnswerOfferPage => ANSWER_OFFER_PAGES.some((name) => name === page);
const nonBlank = (text: unknown): text is string => typeof text === 'string' && !!text.trim();

/** The page the model offers: the one of the person's own deals it names, or else the conversation's own deal. */
function pageOffer(state: State, scope: Scope, raw: RawOffer): AnswerOffer | undefined {
  if (!isPage(raw.page)) return undefined;
  const own = myDeals(state);
  const named = typeof raw.deal === 'string' ? dealByName(own, raw.deal) : undefined;
  const dealId = named?.id ?? (raw.deal === undefined && scope.kind !== 'all' ? scope.dealId : undefined);
  return dealId && state.deals[dealId] ? { kind: 'page', dealId, page: raw.page } : undefined;
}

/**
 * The offer as the conversation can act on it, or none. **Add All Unresolved** and **Log Question** are offered only in
 * a conversation about a deal, as the slash commands are.
 */
export function checkedOffer(state: State, scope: Scope, raw: unknown): AnswerOffer | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const offer = raw as RawOffer;
  if (offer.action === 'open page') return pageOffer(state, scope, offer);
  if (scope.kind !== 'deal' || !state.deals[scope.dealId]) return undefined;
  if (offer.action === 'add unresolved') return { kind: 'unresolved', dealId: scope.dealId };
  if (offer.action === 'log question' && nonBlank(offer.question)) return { kind: 'question', text: offer.question };
  return undefined;
}
