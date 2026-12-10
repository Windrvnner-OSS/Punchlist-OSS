import { QUESTION_RESTORE_SCHEMA, schemaOf, type Envelope } from '../domain/model';
import type { Loaded, Write } from '../ports';
import type { RecChange, RecState } from './changeLines';
import type { VersionGraph } from './changeLogHeads';

/** Present a lone head with the PCs whose versions agree and, for a deletion note, its writer (#1928). */
export function loadedSingleHead(
  state: RecState, envelope: Envelope, graph: Pick<VersionGraph, 'version'>, localPc: string,
): Loaded {
  const { kind, id, rev, heads, tips } = state;
  const alike = tips.length > 1 ? tips.flatMap((tip) => {
    const version = graph.version(tip);
    if (!version || version.del) return [];
    return [{ by: version.by, from: version.from, ...(version.pc === localPc ? { here: true as const } : {}) }];
  }) : [];
  return {
    kind, id, rev, envelope,
    ...(alike.length > 1 ? { alike } : {}),
    ...(kind === 'tombstone' ? { tombstoneFrom: heads[0].from } : {}),
  };
}

/** Keep beside writes marked in the log so Undo of a choice can restore its alternatives (#1928). */
export function recordChangeForWrite(write: Write, ver: string, base: string[], priorSchema?: number): RecChange {
  const { kind, id, data } = write;
  // #1931: An older build can fold away this explicit choice, so it must not edit it.
  const restore = write.beside && kind === 'question' ? QUESTION_RESTORE_SCHEMA : 1;
  const minimum = Math.max(restore, schemaOf(kind, data));
  return {
    kind, id, ver, base, data, schema: Math.max(priorSchema ?? 0, minimum),
    ...(write.beside ? { beside: true } : {}),
  };
}
