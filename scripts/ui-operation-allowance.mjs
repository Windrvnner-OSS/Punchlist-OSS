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

// #1739: Main caps each group's count of each chain in each file.
function groupPaths(baseline) {
  const paths = baseline.flatMap((group) => allowedPaths(group).map((entry) => ({ ...entry, group: group.group })));
  return Map.groupBy(paths, ({ group, file, chain }) => JSON.stringify([group, file, chain]));
}

export function checkHistory(baseline, prior, hits) {
  if (!prior) return [];
  const before = groupPaths(prior);
  const priorOrder = new Map(prior.map(({ group }, index) => [group, index]));
  const released = releasedByDeletedGroups(prior, baseline, hits);
  const relabels = freedByRelabels(prior, baseline);
  const problems = [];
  for (const [id, paths] of groupPaths(baseline)) {
    let raised = paths.length - (before.get(id)?.length ?? 0);
    if (raised <= 0) continue;
    const [{ group, file, chain }] = paths;
    raised -= takeHandovers(paths, released, priorOrder.get(group), raised);
    raised -= takeRelabels(paths, before.get(id) ?? [], relabels, raised);
    for (let index = 0; index < raised; index++) {
      problems.push(`Temporary operation is above main's allowance: ${file} ${chain}`);
    }
  }
  return problems;
}

// #1739: A migration can release only the exact entries of a group it deletes.
function releasedByDeletedGroups(prior, baseline, hits) {
  // #1739: A stale listing cannot hand over an allowance to a different line in the current source.
  const actual = hits && new Set(hits.map(entryKey));
  const current = new Set(baseline.map(({ group }) => group));
  const released = new Map();
  for (const [index, group] of prior.entries()) {
    if (current.has(group.group)) continue;
    for (const entry of allowedPaths(group)) {
      const id = entryKey(entry);
      if (!actual || actual.has(id)) released.set(id, index);
    }
  }
  return released;
}

// #1739: Each released entry covers one increase, only for a group that followed its owner in the prior baseline.
function takeHandovers(paths, released, receiverIndex, raised) {
  if (receiverIndex === undefined) return 0;
  let covered = 0;
  for (const entry of paths) {
    const id = entryKey(entry);
    const ownerIndex = released.get(id);
    if (ownerIndex === undefined || ownerIndex >= receiverIndex) continue;
    released.delete(id);
    covered++;
    if (covered === raised) break;
  }
  return covered;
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

const relabelSite = ({ group, file, source, column, chain }) =>
  JSON.stringify([group, file, source, column, chain.split(' -> ').at(-1)]);

// #1739: A chain a group no longer lists on a line frees its allowance for another chain to the same call from the
// same line, so the list never grows when only the route to the call changes.
const listingKey = ({ group, file, source, column, chain }) => JSON.stringify([group, file, source, column, chain]);

function withGroup(baseline) {
  return baseline.flatMap((group) => allowedPaths(group).map((entry) => ({ ...entry, group: group.group })));
}

// The entries of `from` that `other` does not hold, counting repeats of the same listing.
function missingFrom(from, other) {
  const held = new Map();
  for (const entry of other) held.set(listingKey(entry), (held.get(listingKey(entry)) ?? 0) + 1);
  return from.filter((entry) => {
    const id = listingKey(entry);
    const count = held.get(id) ?? 0;
    if (count > 0) held.set(id, count - 1);
    return count === 0;
  });
}

function freedByRelabels(prior, baseline) {
  const freed = new Map();
  for (const entry of missingFrom(withGroup(prior), withGroup(baseline))) {
    const site = relabelSite(entry);
    freed.set(site, (freed.get(site) ?? 0) + 1);
  }
  return freed;
}

// #1739: Each freed allowance covers one new chain of the group, for the same line and the same call.
function takeRelabels(paths, earlier, freed, raised) {
  let covered = 0;
  for (const entry of missingFrom(paths, earlier)) {
    const site = relabelSite(entry);
    if (!(freed.get(site) > 0)) continue;
    freed.set(site, freed.get(site) - 1);
    covered++;
    if (covered === raised) break;
  }
  return covered;
}
