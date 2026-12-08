export const PRIVATE_FOLDER_MODE: number;
export const PRIVATE_FILE_MODE: number;
export function makePrivateFolder(folder: string): void;
export function temporaryFileName(target: string, extension?: string): string;
export function replaceFile(target: string, data: string | Uint8Array, options?: {
  place?: (temporary: string, target: string) => void;
  attempt?: (step: () => void) => void;
  /** the permissions of a newly made file, such as 0o600 for the owner only */
  mode?: number;
}): void;
export function placeWithoutReplacing(temporary: string, target: string): void;
export function makeStagingFolder(parent: string, owner?: string): string;
