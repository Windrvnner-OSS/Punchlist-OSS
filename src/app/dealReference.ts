import type { Deal } from '../domain/model';
import { namesMatch } from '../domain/names';
import { fail, notFound, ok, type Result } from '../domain/result';
import { cleanName, withProject } from './commands/deals';
import { myDeals } from './dealUi';
import type { State } from './state';

// #1739: A blank reference could otherwise match a deal named "Project".
export const nonblankDealReference = /\S/;
export const blankDealReferenceMessage = 'Enter a deal ID or name';

export const dealLine = (deal: Deal) => `${deal.name} (${deal.counterparty}) [${deal.id}]`;

export function resolveDealReference(state: State, reference: string): Result<string> {
  if (!nonblankDealReference.test(reference)) {
    return fail({ kind: 'invalid', message: blankDealReferenceMessage });
  }
  if (Object.hasOwn(state.deals, reference)) return ok(reference);
  const name = withProject(cleanName(reference));
  const matches = myDeals(state).filter((deal) => namesMatch(name, deal.name));
  if (matches.length === 0) return fail(notFound('Deal not found', reference));
  if (matches.length === 1) return ok(matches[0].id);
  return fail({
    kind: 'rejected',
    reason: 'ambiguous',
    message: `More than one deal is named ${reference}: ${matches.map(dealLine).join('; ')}`,
    matches: matches.map(({ id, name }) => ({ id, name })),
  });
}
