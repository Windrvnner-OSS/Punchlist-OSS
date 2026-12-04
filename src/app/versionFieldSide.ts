import type { VersionPick } from './qaLog';

export type VersionFields = Record<string, 'app' | 'log'>;

export function versionFieldSide(pick: VersionPick, fields: VersionFields | undefined, key: string) {
  return fields?.[key] ?? (pick === 'log' ? 'log' : 'app');
}
