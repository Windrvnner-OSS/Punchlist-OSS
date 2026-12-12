// #2098 A family round that fails rests before it starts again, and each further failure in a row doubles the rest,
// the way the report sweep does, so a slice the model cannot answer is not re-sent every interval for ever.
const MOST_DOUBLINGS = 5;

export function familyRest(retryEvery: () => number, now: () => number) {
  const failures = new Map<string, { count: number; until: number }>();
  return {
    resting: (dealId: string) => (failures.get(dealId)?.until ?? 0) > now(),
    failed(dealId: string) {
      const count = (failures.get(dealId)?.count ?? 0) + 1;
      failures.set(dealId, { count, until: now() + retryEvery() * 2 ** Math.min(count - 1, MOST_DOUBLINGS) });
    },
    succeeded: (dealId: string) => failures.delete(dealId),
    forget: (dealId: string) => failures.delete(dealId),
  };
}
