import type { Evidence } from './familyEvidence';

type Order = -1 | 0 | 1;
type Witness = readonly [Evidence, Evidence];
const compare = <T extends number | string | bigint>(left?: T, right?: T): Order =>
  left === undefined || right === undefined || left === right ? 0 : left < right ? -1 : 1;

// Task 8 tests the provisional single-token pattern against numbered series.
const PROVISIONAL_VERSION_TOKEN = /[\p{L}\p{N}]+|[^\p{L}\p{N}]+/gu;

export function versionSequence(left?: string, right?: string): Order {
  const leftTokens = left?.match(PROVISIONAL_VERSION_TOKEN);
  const rightTokens = right?.match(PROVISIONAL_VERSION_TOKEN);
  if (!leftTokens || !rightTokens || leftTokens.length !== rightTokens.length) return 0;
  const changed = leftTokens.flatMap((token, index) => token === rightTokens[index] ? [] : [index]);
  if (changed.length !== 1) return 0;
  const a = leftTokens[changed[0]];
  const b = rightTokens[changed[0]];
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return compare(BigInt(a), BigInt(b));
  if (/^\p{L}$/u.test(a) && /^\p{L}$/u.test(b)) return compare(a.toLowerCase(), b.toLowerCase());
  return 0;
}

function pathOrders(left: Evidence, right: Evidence): Order[] {
  const orders: Order[] = [];
  for (const a of left.places) {
    const dates = a.components.flatMap(({ date }) => date ? [date] : []);
    for (const b of right.places) {
      const other = b.components.flatMap(({ date }) => date ? [date] : []);
      if (dates.length !== other.length) continue;
      for (const [index, date] of dates.entries()) orders.push(compare(date, other[index]));
    }
  }
  return orders;
}

export function writtenOrders(left: Evidence, right: Evidence) {
  return [
    ...pathOrders(left, right),
    compare(left.statedDate, right.statedDate),
    versionSequence(left.stated?.version?.quote, right.stated?.version?.quote),
  ].filter((order) => order !== 0);
}

export function strongOrders(left: Evidence, right: Evidence) {
  return [
    ...writtenOrders(left, right),
    savedOrder(left.metadata, right.metadata, 'created'),
    savedOrder(left.metadata, right.metadata, 'modified'),
  ].filter((order) => order !== 0);
}

/** Times of day order two saves only when both properties carry one; otherwise the dates decide. */
function savedOrder(left: Evidence['metadata'], right: Evidence['metadata'], field: 'created' | 'modified') {
  const moment = `${field}At` as const;
  return left[moment] && right[moment] ? compare(left[moment], right[moment]) : compare(left[field], right[field]);
}

function weakOrders(left: Evidence, right: Evidence) {
  const firstSeen = new Map(right.firstSeen);
  const orders = left.firstSeen.map(([pc, at]) => compare(at, firstSeen.get(pc)));
  for (const a of [left, ...left.copies ?? []]) {
    for (const b of [right, ...right.copies ?? []]) {
      for (const [pc, times] of Object.entries(a.times ?? {})) {
        orders.push(compare(times.created, b.times?.[pc]?.created));
        orders.push(compare(times.modified, b.times?.[pc]?.modified));
      }
    }
  }
  return orders.filter((order) => order !== 0);
}

export type VersionOrder = readonly (readonly [older: string, newer: string])[];
type Links = Map<string, Set<string>>;

function* reachable(links: Links, starts: Iterable<string>): Generator<string> {
  const seen = new Set<string>();
  const next = [...starts];
  while (next.length) {
    const id = next.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    yield id;
    for (const newer of links.get(id) ?? []) next.push(newer);
  }
}

function reaches(links: Links, start: string, target: string): boolean {
  for (const id of reachable(links, [start])) {
    if (id === target) return true;
  }
  return false;
}

function linkVersions(links: Links, older: string, newer: string) {
  const after = links.get(older) ?? new Set<string>();
  after.add(newer);
  links.set(older, after);
}

function addOrder(links: Links, left: string, right: string, order: Order): boolean {
  const [older, newer] = order < 0 ? [left, right] : [right, left];
  if (reaches(links, newer, older)) return false;
  linkVersions(links, older, newer);
  return true;
}

/** Orders that imply the same version pairs have the same sorted transitive closure. */
export function orderClosure(order: VersionOrder = []): VersionOrder {
  const links: Links = new Map();
  for (const [older, newer] of order) linkVersions(links, older, newer);
  return [...links.keys()].sort().flatMap((older) =>
    [...reachable(links, links.get(older)!)].sort().map((newer) => [older, newer] as const));
}

export function familyOrder(
  versions: readonly (readonly string[])[], witnesses: readonly Witness[], byId: ReadonlyMap<string, Evidence>,
): { conflict: boolean; latest?: string; order?: VersionOrder } {
  const versionOf = new Map(versions.flatMap((ids) => ids.map((id) => [id, ids[0]] as const)));
  const edges = new Map<string, { left: string; right: string; strong: Set<Order>; weak: Set<Order> }>();
  for (const witness of witnesses) {
    const [a, b] = witness;
    const from = versionOf.get(a.docId)!;
    const to = versionOf.get(b.docId)!;
    const [left, right] = from < to ? [from, to] : [to, from];
    const [first, second] = from < to ? witness : [b, a];
    const key = JSON.stringify([left, right]);
    const edge = edges.get(key) ?? { left, right, strong: new Set<Order>(), weak: new Set<Order>() };
    for (const order of strongOrders(first, second)) edge.strong.add(order);
    for (const order of weakOrders(first, second)) edge.weak.add(order);
    edges.set(key, edge);
  }

  const links: Links = new Map();
  for (const { left, right, strong } of edges.values()) {
    const order = strong.values().next().value;
    if (strong.size > 1 || (order !== undefined && !addOrder(links, left, right, order))) {
      return { conflict: true };
    }
  }
  // Weak evidence cannot overturn a strong edge or choose among conflicting weak observations.
  const withWeak: Links = new Map([...links].map(([id, after]) => [id, new Set(after)]));
  for (const { left, right, strong, weak } of edges.values()) {
    if (!strong.size && weak.size === 1 && !addOrder(withWeak, left, right, weak.values().next().value!)) {
      return orderedFamily(versions, byId, links);
    }
  }
  return orderedFamily(versions, byId, withWeak);
}

function orderedFamily(versions: readonly (readonly string[])[], byId: ReadonlyMap<string, Evidence>, links: Links) {
  const order = [...links].flatMap(([older, after]) => [...after].map((newer) => [older, newer] as const));
  return { conflict: false, latest: newest(versions, byId, order), order };
}

function newest(versions: readonly (readonly string[])[], byId: ReadonlyMap<string, Evidence>, order: VersionOrder) {
  const present = versions.filter((ids) => ids.some((id) => !byId.get(id)?.gone)).map((ids) => ids[0]);
  return newestAmong(present, order);
}

/** #1801: A live version is ruled out if it precedes another live version, even through gone versions. */
export function newestAmong(versionIds: readonly string[], order: VersionOrder = []): string | undefined {
  const before = new Map<string, string[]>();
  for (const [older, newer] of order) {
    const predecessors = before.get(newer) ?? [];
    predecessors.push(older);
    before.set(newer, predecessors);
  }
  const earlier = new Set<string>();
  const pending = versionIds.flatMap((id) => before.get(id) ?? []);
  while (pending.length) {
    const id = pending.pop()!;
    if (earlier.has(id)) continue;
    earlier.add(id);
    for (const predecessor of before.get(id) ?? []) pending.push(predecessor);
  }
  const newest = versionIds.filter((id) => !earlier.has(id));
  if (newest.length === 1) return newest[0];
}
