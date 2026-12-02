import { fail, failedWith, ok, type Result } from '../domain/result';
import type { KeptImports, LocalStore } from '../ports';

const MIGRATED = 'window-storage-migrated';

/** Only a complete, acknowledged transfer lets the window start editing. */
export async function moveWindowStorage(
  local: LocalStore, imports: KeptImports, readLegacy: () => Record<string, unknown>, legacy: KeptImports,
): Promise<Result<void>> {
  if (local.read(MIGRATED) === true) return ok(undefined);
  try {
    const values = readLegacy();
    const [old, kept] = await Promise.all([legacy.read(() => {}), imports.read(() => {})]);
    if (old === 'unavailable' || typeof kept === 'string') {
      return fail({ kind: 'failed', message: 'The kept imports could not be read' });
    }
    for (const [key, value] of Object.entries(values)) {
      if (local.read(key) !== null) continue;
      const saved = local.write(key, value);
      if (!saved.ok) return saved;
    }
    // A submission and its workbook must belong to the same attempt.
    const newerKeys = new Set(kept.map(({ key }) => key));
    const missing = old === 'memory' ? [] : old.filter(({ key }) => !newerKeys.has(key));
    if (missing.length && !await imports.write(missing)) {
      return fail({ kind: 'failed', message: 'The kept imports could not be saved' });
    }
    return local.write(MIGRATED, true);
  } catch (error) {
    return failedWith('The previous window data could not be transferred', error);
  }
}
