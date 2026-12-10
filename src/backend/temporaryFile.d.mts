export const PRIVATE_FOLDER_MODE: number;
export const PRIVATE_FILE_MODE: number;
export function makePrivateFolder(folder: string): void;
export function temporaryFileName(target: string, extension?: string): string;
export function replaceFile(target: string, data: string | Uint8Array, options?: {
  place?: (temporary: string, target: string) => void;
  attempt?: (step: () => void) => void;
  /** the permissions of a newly made file, such as 0o600 for the owner only */
  mode?: number;
  stage?: string;
}): void;
export function placeWithoutReplacing(
  temporary: string, target: string, mode?: number, options?: {
    keepPartial?: boolean;
    created?: () => void;
    failedClaim?: (claim: import('node:fs').BigIntStats, intended: Uint8Array) => void;
  },
): void;
export function fileClaimAt(target: string, claimed: import('node:fs').BigIntStats): 'same' | 'other' | 'unknown';
export function copyWithoutReplacing(
  temporary: string, target: string, options?: {
    created?: () => void;
    keepPartial?: boolean;
    stoppedShort?: (length: number) => void;
    failedClaim?: (claim: import('node:fs').BigIntStats, intended: Uint8Array) => void;
    write?: (fd: number, bytes: Uint8Array) => void;
    retainUnflushed?: (fd: number) => void;
    mode?: number;
  },
): void;
export function makeStagingFolder(parent: string, owner?: string): string;

/** Where a working file that could not be removed is reported; with no argument, back to a process warning. */
export function reportWorkingFilesTo(report?: (error: unknown) => void): void;
