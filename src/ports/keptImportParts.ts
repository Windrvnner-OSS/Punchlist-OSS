import type { KeptImportChange, KeptImportPart } from './index';

/** Apply a batch in order, replacing only the parts it names. */
export function updatedKeptParts(
  before: KeptImportPart[], changes: readonly KeptImportChange[],
): KeptImportPart[] {
  const imports = new Map<string, Map<string, KeptImportPart>>();
  const put = (entry: KeptImportPart) => {
    const parts = imports.get(entry.key) ?? new Map<string, KeptImportPart>();
    parts.set(entry.part, entry);
    imports.set(entry.key, parts);
  };
  for (const entry of before) put(entry);
  for (const change of changes) {
    if ('drop' in change) imports.delete(change.key);
    else put(change);
  }
  return [...imports.values()].flatMap((parts) => [...parts.values()]);
}
