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

export function hostedIntakeRequired(request: { name: string; input: unknown }): boolean {
  if (request.name === 'AttachSelectedFile' || request.name === 'AttachChatFile') return true;
  if (request.name !== 'PreviewQaImport') return false;
  const { input } = request;
  return !!input && typeof input === 'object' && !Array.isArray(input) && !Object.hasOwn(input, 'rows');
}
