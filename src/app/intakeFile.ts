import { fail, invalid, type Result } from '../domain/result';
import type { ImportFile, ImportSource } from './importFile';

const files = new WeakMap<object, ImportFile>();

export function attachIntake(input: object, file: ImportFile): void {
  files.set(input, file);
}

export const selectedIntake = (input: object) => files.get(input);

export function intakeSource(input: { path: string }): ImportSource {
  return selectedIntake(input) ?? input.path;
}

export const stageFirst = () => fail(invalid('stage the file first: pass the file with fileGrant'));

export type TakeIntake = (grant: string) => Result<ImportFile>;

/** The checklist reads that take a file; a paste or a held preview takes none. */
const CHECKLIST_FILE_READS = ['ReadChecklistImport', 'PreviewChecklistImport'];

export function hostedIntakeRequired(request: { name: string; input: unknown }): boolean {
  if (request.name === 'AttachSelectedFile') return true;
  const { input } = request;
  const object = !!input && typeof input === 'object' && !Array.isArray(input);
  if (CHECKLIST_FILE_READS.includes(request.name)) return object && Object.hasOwn(input, 'path');
  if (request.name !== 'PreviewQaImport') return false;
  return object && !Object.hasOwn(input, 'rows');
}
