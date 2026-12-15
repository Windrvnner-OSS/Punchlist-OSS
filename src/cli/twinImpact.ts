import type { twinSimilarities } from '../app/dupes';
import { escapeLine } from './escapeLine';

type Twin = ReturnType<typeof twinSimilarities>;

const quoted = (value: string) => `"${escapeLine(value)}"`;
const sideBySide = (label: string, existing: string, wanted: string) =>
  `  ${label}: existing ${quoted(existing)}, new ${quoted(wanted)}`;

/** How many of the likely duplicate's documents the new folders hold, by name and size (decisions.md). */
function documentsLine(twin: Twin): string {
  const label = '  Documents with the same name and size:';
  if (twin.documentsMatched === null) return `${label} not compared (no folders were given)`;
  if (!twin.documentsInExistingRoom) return `${label} the existing deal has no data-room documents`;
  const held = `the new folders hold ${twin.documentsInNewFolders} files`;
  return `${label} ${twin.documentsMatched} of the existing deal's ${twin.documentsInExistingRoom} (${held})`;
}

/**
 * The likely duplicate's similarities as labelled lines, every value as stored (#1739). The data itself stays whole in
 * `--format json`; this is how a person at a terminal reads it. Undefined for any other command's impact.
 */
export function twinImpactLines(impact: unknown): string[] | undefined {
  const twin = (impact as { twin?: Twin } | undefined)?.twin;
  if (typeof twin !== 'object' || twin === null) return undefined;
  return [
    sideBySide('Counterparty', twin.counterparty, twin.newCounterparty),
    sideBySide('Structure', twin.structure, twin.newStructure),
    sideBySide('Sector', twin.sector, twin.newSector),
    sideBySide('Technology', twin.technology, twin.newTechnology),
    `  Created: ${escapeLine(twin.createdAt)}`,
    documentsLine(twin),
  ];
}
