import type { Deal } from '../domain/model';
import { nameCanon } from '../domain/names';

function creationDay(deal: Deal) {
  const made = new Date(deal.createdAt);
  if (Number.isNaN(+made)) return '';
  return made.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function countLabels(labels: string[]) {
  const counts = new Map<string, number>();
  for (const label of labels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return counts;
}

/** Compute the full and shortest distinguishing labels for a group of same-named deals (#27, #262). */
export function dealTwins(group: Deal[]): Map<string, { full: string; short: string }> {
  if (group.length < 2) return new Map(group.map(({ id }) => [id, { full: '', short: '' }]));
  const rows = group.map((deal) => ({ id: deal.id, party: deal.counterparty.trim(), day: creationDay(deal) }));
  const partyKey = nameCanon(rows.map(({ party }) => party));
  const parties = countLabels(rows.map(({ party }) => partyKey(party)));
  const days = countLabels(rows.map(({ day }) => day));
  return new Map(rows.map(({ id, party, day }) => {
    const full = [party, day].filter(Boolean).join(' · ');
    const short = party && parties.get(partyKey(party)) === 1 ? party : day && days.get(day) === 1 ? day : full;
    return [id, { full, short }];
  }));
}

/** Group deals by name once and compute the labels only for groups the caller uses. */
export function dealTwinGroups(deals: Iterable<Deal>) {
  const allDeals = [...deals];
  const keyOf = nameCanon(allDeals.map((deal) => deal.name));
  const named = new Map<string, Deal[]>();
  for (const deal of allDeals) {
    const key = keyOf(deal.name);
    const matches = named.get(key) ?? [];
    matches.push(deal);
    named.set(key, matches);
  }
  const labels = new Map<string, ReturnType<typeof dealTwins>>();
  return (name: string) => {
    const key = keyOf(name);
    const matches = named.get(key);
    if (!matches || matches.length < 2) return;
    let group = labels.get(key);
    if (!group) {
      group = dealTwins(matches);
      labels.set(key, group);
    }
    return group;
  };
}
