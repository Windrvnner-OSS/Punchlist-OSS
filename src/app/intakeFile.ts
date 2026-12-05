import { fail, invalid, type Result } from '../domain/result';
import type { ImportFile, ImportSource } from './importFile';

const files = new WeakMap<object, ImportFile>();

export function attachIntake(input: object, file: ImportFile): void {
  files.set(input, file);
}

/** A copy of `input` with `fields` that keeps the staged file the original carries. */
export function withIntake<T extends object>(input: object, fields: T): T {
  const file = files.get(input);
  if (file) files.set(fields, file);
  return fields;
}

export const selectedIntake = (input: object) => files.get(input);

export function intakeSource(input: { path: string }): ImportSource {
  return selectedIntake(input) ?? input.path;
}

export const stageFirst = () => fail(invalid('stage the file first: pass the file with fileGrant'));

export type TakeIntake = (grant: string) => Result<ImportFile>;

/** The reads that take a file (a checklist, or a log to adopt); a paste or a held preview takes none. */
const CHECKLIST_FILE_READS = ['ReadChecklistImport', 'PreviewChecklistImport', 'KeepImportedLog'];

export function hostedIntakeRequired(request: { name: string; input: unknown; fileGrant?: string }): boolean {
  if (request.name === 'AttachSelectedFile' || request.name === 'AttachChatFile') return true;
  const issues = request.name === 'PreviewIssuesList' || request.name === 'ApplyIssuesList';
  const checklist = CHECKLIST_FILE_READS.includes(request.name);
  // the input is read only for the requests that can take a file: a refused request never has its input touched
  const qaImport = request.name === 'PreviewQaImport' || request.name === 'ApplyQaImport';
  if (!checklist && !issues && !qaImport) return false;
  const { input } = request;
  const object = !!input && typeof input === 'object' && !Array.isArray(input);
  if (issues) return !!request.fileGrant && object && Object.hasOwn(input, 'path');
  return checklist ? object && Object.hasOwn(input, 'path') : object && !Object.hasOwn(input, 'rows');
}
