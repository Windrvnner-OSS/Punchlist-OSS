import { posix, win32 } from 'node:path';
import { dataRoomPathPattern, fullDataRoomPathMessage, isFullDataRoomPath } from '../domain/dataRoomPath';
import { fail, invalid, ok, type Result } from '../domain/result';

export type PathStyle = 'win32' | 'posix';
type PathResolver = (value: unknown) => Result<unknown>;

function resolveFolderPath(value: unknown, cwd: string, style: PathStyle): Result<unknown> {
  if (typeof value !== 'string' || value === '') return ok(value);
  if (style === 'posix') return ok(dataRoomPathPattern.test(value) ? value : posix.resolve(cwd, value));
  // An incomplete UNC path is not resolved onto the current drive. The host refuses it as supplied.
  if (isFullDataRoomPath(value, 'win32') || /^[\\/]{2}/.test(value)) return ok(value);
  const drive = /^[a-z]:/i.exec(value)?.[0];
  if (drive && drive.toLowerCase() !== cwd.slice(0, 2).toLowerCase()) {
    return fail(invalid(fullDataRoomPathMessage));
  }
  return ok(win32.resolve(cwd, value));
}

function resolveList(value: unknown, resolve: PathResolver): Result<unknown> {
  if (!Array.isArray(value)) return ok(value);
  const list: unknown[] = [];
  for (const item of value) {
    const resolved = resolve(item);
    if (!resolved.ok) return resolved;
    list.push(resolved.value);
  }
  return ok(list);
}

/** Only new local selections are caller-relative. Recorded folder identifiers and file staging are separate (#1885). */
export function resolveFolderInput(
  name: string, input: Record<string, unknown>, cwd?: string,
  style: PathStyle = process.platform === 'win32' ? 'win32' : 'posix',
): Result<Record<string, unknown>> {
  const resolve: PathResolver = (value) => resolveFolderPath(value, cwd ?? process.cwd(), style);
  const fields = (key: string, resolved: Result<unknown>) => resolved.ok
    ? ok(Object.hasOwn(input, key) ? { ...input, [key]: resolved.value } : input) : resolved;
  switch (name) {
    case 'ScanDealFolder': return fields('paths', resolveList(input.paths, resolve));
    default: return ok(input);
  }
}
