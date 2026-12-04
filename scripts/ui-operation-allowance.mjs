export const key = ({ file, source, column, chain, occurrence }) =>
  JSON.stringify([file, source, column, chain, occurrence]);

export function allowedPaths({ files, symbols }) {
  return Object.entries(files).flatMap(([file, paths]) => paths.flatMap(({ source, column, chains }) =>
    chains.map(([occurrence, ...ids]) => ({
      file, source, column, occurrence, chain: ids.map((id) => symbols[id]).join(' -> '), root: symbols[ids.at(-1)],
    }))));
}

const historyPaths = (groups) => groups.flatMap((group) =>
  allowedPaths(group).map((entry) => ({ ...entry, group: group.group })));
const historyKey = (entry) => JSON.stringify([entry.group, key(entry)]);
const siteKey = ({ group, file, source, column, root }) => JSON.stringify([group, file, source, column, root]);

export function checkHistory(baseline, prior) {
  if (!prior) return [];
  const unused = new Map(historyPaths(prior).map((entry) => [historyKey(entry), entry]));
  // Reserve exact matches first so a re-keyed path cannot reuse their allowance.
  const rekeyed = historyPaths(baseline).filter((entry) => !unused.delete(historyKey(entry)));
  const remaining = new Map();
  for (const entry of unused.values()) {
    const site = siteKey(entry);
    remaining.set(site, (remaining.get(site) ?? 0) + 1);
  }
  const problems = [];
  for (const entry of rekeyed) {
    const site = siteKey(entry);
    const count = remaining.get(site) ?? 0;
    if (count > 0) remaining.set(site, count - 1);
    else problems.push(`Temporary operation is above main's allowance: ${entry.file} ${entry.chain}`);
  }
  return problems;
}
