import type { Line } from './changeLines';

export type HeldLine = { line: Line; missing: Set<string> };
export type Waiting = { line: Line; missing: string[] }[];

/** #2277: Propagate each absent version to its dependents once, even through shared tails and cycles. */
export function waitingFor(held: Map<string, HeldLine>, waitedOn: Map<string, Set<string>>): Waiting {
  const holder = new Map<string, string>();
  for (const [identity, { line }] of held) {
    for (const record of line.recs) holder.set(record.ver, identity);
  }
  const roots = new Map<string, string[]>();
  for (const [version, direct] of waitedOn) {
    if (holder.has(version)) continue;
    const dependents = new Set(direct);
    // Set iteration also visits lines added during the walk.
    for (const identity of dependents) {
      const missing = roots.get(identity) ?? [];
      missing.push(version);
      roots.set(identity, missing);
      for (const record of held.get(identity)!.line.recs) {
        if (holder.get(record.ver) !== identity) continue;
        for (const next of waitedOn.get(record.ver) ?? []) dependents.add(next);
      }
    }
  }
  // A closed loop still names the versions each line directly waits for.
  return [...held].map(([identity, { line, missing }]) => ({
    line, missing: roots.get(identity) ?? [...missing],
  }));
}
