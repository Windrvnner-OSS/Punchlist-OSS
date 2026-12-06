import type { VersionGraph } from './changeLogHeads';

/**
 * A write beside a normal version shares its bases. Beside a choice, it bases on the alternatives' parents
 * instead, so Undo of the choice can bring back its alternatives without the beside write replacing them (#1928).
 */
export function basesForBesideWrite(tips: readonly string[], graph: Pick<VersionGraph, 'version'>): string[] {
  const bases = tips.map((tip) => graph.version(tip)?.base ?? []);
  const alternatives = new Set(bases.filter((parents) => parents.length > 1).flat());
  const beside = bases.flatMap((parents) =>
    parents.length < 2 ? parents : parents.flatMap((parent) => graph.version(parent)?.base ?? []));
  // An equivalent tip can also name an alternative from the choice. Keep those alternatives unconsumed.
  return [...new Set(beside)].filter((parent) => !alternatives.has(parent));
}
