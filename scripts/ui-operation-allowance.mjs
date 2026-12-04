// The listing of an entry in the baseline, text and column included: two entries never share one.
export const entryKey = ({ file, source, column, chain, occurrence }) =>
  JSON.stringify([file, source, column, chain, occurrence]);

// #1739: A hit and an allowance match by file, symbol chain and occurrence. The text and column of the line do not
// matter, so editing a line that still reaches the same operation needs no new allowance.
export const key = ({ file, chain, occurrence }) => JSON.stringify([file, chain, occurrence]);

export function allowedPaths({ files, symbols }) {
  return Object.entries(files).flatMap(([file, paths]) => paths.flatMap(({ source, column, chains }) =>
    chains.map(([occurrence, ...ids]) => ({
      file, source, column, occurrence, chain: ids.map((id) => symbols[id]).join(' -> '),
    }))));
}

// Every allowed path with its group, numbered from 1 within its file and chain. The last group is numbered first,
// so a group that leaves at its merge turn never changes the numbers of the groups that remain.
export function numberedPaths(baseline) {
  const counts = new Map();
  return [...baseline].reverse().flatMap((group) => allowedPaths(group).map((entry) => {
    const chainKey = JSON.stringify([entry.file, entry.chain]);
    const occurrence = (counts.get(chainKey) ?? 0) + 1;
    counts.set(chainKey, occurrence);
    return { ...entry, occurrence, group: group.group };
  }));
}

// How many paths of each chain each group holds in each file.
function groupCounts(baseline) {
  const counts = new Map();
  for (const { group, files, symbols } of baseline) {
    for (const entry of allowedPaths({ files, symbols })) {
      const id = JSON.stringify([group, entry.file, entry.chain]);
      counts.set(id, { ...entry, count: (counts.get(id)?.count ?? 0) + 1 });
    }
  }
  return counts;
}

// A group's count of a chain in a file never rises above what the merge base holds for that group, so a path
// can neither be added nor move to a later group, and one group dropping a path never affects another.
export function checkHistory(baseline, prior) {
  if (!prior) return [];
  const before = groupCounts(prior);
  const handover = releasedByDeletedGroups(before, baseline);
  return [...groupCounts(baseline)].flatMap(([id, { file, chain, count }]) => {
    const raised = Math.max(count - (before.get(id)?.count ?? 0), 0);
    const chainKey = JSON.stringify([file, chain]);
    const covered = Math.min(raised, handover.get(chainKey) ?? 0);
    handover.set(chainKey, (handover.get(chainKey) ?? 0) - covered);
    return Array.from({ length: raised - covered }, () =>
      `Temporary operation is above main's allowance: ${file} ${chain}`);
  });
}

// #1739: A group deleted by its own migration hands its paths to a later group, so the union never widens.
function releasedByDeletedGroups(before, baseline) {
  const current = new Set(baseline.map(({ group }) => group));
  const released = new Map();
  for (const [id, { file, chain, count }] of before) {
    if (current.has(JSON.parse(id)[0])) continue;
    const chainKey = JSON.stringify([file, chain]);
    released.set(chainKey, (released.get(chainKey) ?? 0) + count);
  }
  return released;
}

// A chain with more hits in a file than the baseline allows is reported with every line it is reached on.
function surplusHits(hits, allowed) {
  const hitsOf = Map.groupBy(hits, ({ file, chain }) => JSON.stringify([file, chain]));
  const allowedOf = Map.groupBy(allowed, ({ file, chain }) => JSON.stringify([file, chain]));
  return [...hitsOf].flatMap(([chainKey, found]) => {
    const allowedCount = allowedOf.get(chainKey)?.length ?? 0;
    if (found.length <= allowedCount) return [];
    const lines = [...new Set(found.map(({ line }) => line))].join(',');
    return [`${found[0].file}:${lines} ${found[0].chain}: ${found.length} hits, ${allowedCount} allowed`];
  });
}

export function compareHits(hits, baseline) {
  const allowed = numberedPaths(baseline);
  const actualKeys = new Set(hits.map(key));
  const stale = allowed.filter((entry) => !actualKeys.has(key(entry)))
    .map(({ file, source, chain }) => `Stale operation allowance in ${file}: ${source} (${chain})`);
  return [...surplusHits(hits, allowed), ...stale];
}
