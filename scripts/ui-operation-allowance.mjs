export const key = ({ file, source, column, chain, occurrence }) =>
  JSON.stringify([file, source, column, chain, occurrence]);

export function allowedPaths({ files, symbols }) {
  return Object.entries(files).flatMap(([file, paths]) => paths.flatMap(({ source, column, chains }) =>
    chains.map(([occurrence, ...ids]) => ({
      file, source, column, occurrence, chain: ids.map((id) => symbols[id]).join(' -> '),
    }))));
}

export function checkHistory(baseline, prior) {
  if (!prior) return [];
  const groupKey = (group, entry) => JSON.stringify([group, key(entry)]);
  const allowed = new Set(prior.flatMap((group) => allowedPaths(group).map((entry) => groupKey(group.group, entry))));
  // A group deleted by its own migration may hand a path to a later group without widening the union (#1739).
  const current = new Set(baseline.map(({ group }) => group));
  const handedOver = new Set(prior.filter(({ group }) => !current.has(group))
    .flatMap((group) => allowedPaths(group).map(key)));
  return baseline.flatMap((group) => allowedPaths(group)
    .filter((entry) => !allowed.has(groupKey(group.group, entry)) && !handedOver.has(key(entry)))
    .map((entry) => `Temporary operation is above main's allowance: ${entry.file} ${entry.chain}`));
}
