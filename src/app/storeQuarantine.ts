import { failedWith, ok, type Result } from '../domain/result';
import { isStopCut } from '../backend/stopped';
import { noted } from '../ports/errorNotes';
import type { RecordKind } from '../domain/model';
import type { Loaded, Services } from '../ports';
import type { Plan } from './command';
import { schemaOfKind } from './storeRecords';

/** A stored record that could not be read is skipped and noted with its kind, id and revision (#2039). */
export function noteQuarantined(kind: RecordKind, id: string, rev: number, error: unknown): void {
  noted(error, `quarantining a stored ${kind} record ${id} (revision ${rev})`);
}

/**
 * A record in a version clash with no readable version shows nothing; each version's schema issues are noted so
 * the reason is kept. Nothing is written back (#2039).
 */
export function noteUnreadableVersions(kind: RecordKind, loaded: Loaded): void {
  const schema = schemaOfKind(kind);
  for (const version of loaded.conflict ?? []) {
    const stored = version.data;
    const parsed = stored && typeof stored === 'object'
      ? schema?.safeParse({ ...stored, rev: loaded.rev })
      : null;
    if (parsed?.success) continue;
    noted(
      parsed ? parsed.error : 'no data',
      `quarantining ${kind} record ${loaded.id} (revision ${loaded.rev}) version ${version.id}`,
    );
  }
}

/** Run a request's effect: a failure comes back as a result, except a stop's cut, which its owner must see (#2009). */
export async function effectOutcome(
  effect: NonNullable<Plan['effect']>, services: Services, opId: string,
): Promise<Result<Awaited<ReturnType<NonNullable<Plan['effect']>>>>> {
  try {
    return ok(await effect(services, { opId }));
  } catch (error) {
    if (isStopCut(error)) throw error;
    return failedWith('Effect failed', error);
  }
}
