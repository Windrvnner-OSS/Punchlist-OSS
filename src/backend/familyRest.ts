// #2098 A family round that fails rests before it starts again, and each further failure in a row doubles the rest,
// so a slice the model cannot answer is not re-sent every interval for ever. Like the report sweep, an unreachable
// service (sign-out, spend cap, outage) costs nothing to try again, so it never lengthens the rest, and a stop
// sets no rest at all.
const MOST_DOUBLINGS = 5;

export function familyRest(retryEvery: () => number, now: () => number) {
  const failures = new Map<string, { count: number; until: number }>();
  return {
    resting: (dealId: string) => (failures.get(dealId)?.until ?? 0) > now(),
    failed(dealId: string, away = false, stopped = false) {
      if (stopped) return;
      const count = away ? 1 : (failures.get(dealId)?.count ?? 0) + 1;
      const kept = away ? failures.get(dealId)?.count ?? 0 : count;
      failures.set(dealId, { count: kept, until: now() + retryEvery() * 2 ** Math.min(count - 1, MOST_DOUBLINGS) });
    },
    succeeded: (dealId: string) => failures.delete(dealId),
    forget: (dealId: string) => failures.delete(dealId),
  };
}
