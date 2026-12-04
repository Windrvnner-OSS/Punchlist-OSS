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
  return baseline.flatMap((group) => allowedPaths(group)
    .filter((entry) => !allowed.has(groupKey(group.group, entry)))
    .map((entry) => `Temporary operation is above main's allowance: ${entry.file} ${entry.chain}`));
}
