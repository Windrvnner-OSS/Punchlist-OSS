export const PRIVATE_FILE_MODE: number;
export function makePrivateFolder(folder: string): void;
export function cutToBytes(text: string, bytes: number): string;
export function temporaryFileName(target: string, extension?: string): string;
export function replaceFile(target: string, data: string | Uint8Array, options?: {
  place?: (temporary: string, target: string) => void;
  attempt?: (step: () => void) => void;
  /** the permissions of a newly made file, such as 0o600 for the owner only */
  mode?: number;
  stage?: string;
  retained?: boolean;
}): void;
export function placeWithoutReplacing(
  temporary: string, target: string, mode?: number, options?: {
    verifyClaim?: boolean;
    cleanFailure?: boolean;
    restoreDisplaced?: boolean;
    created?: () => void;
    beforeCopy?: () => void;
    independent?: boolean;
    reportLinkFailure?: (error: unknown) => void;
  },
): void;
export function fileClaimAt(target: string, claimed: import('node:fs').BigIntStats): 'same' | 'other' | 'unknown';
export function copyWithoutReplacing(
  temporary: string, target: string, options?: {
    created?: () => void;
    verifyClaim?: boolean;
    cleanFailure?: boolean;
    restoreDisplaced?: boolean;
    stoppedShort?: (length: number) => void;
    write?: (fd: number, bytes: Uint8Array) => void;
    retainUnflushed?: (fd: number) => void;
    mode?: number;
  },
): void;
export function isRetainedStagingFolder(name: string): boolean;
export function makeStagingFolder(parent: string, owner?: string, options?: { retained?: boolean }): string;

/** Where a working file that could not be removed is reported; with no argument, back to a process warning. */
export function reportWorkingFilesTo(report?: (error: unknown) => void): void;

/** Isolate a public name before checking ownership for cleanup. */
export function isolateClaim(
  target: string, claim: import('node:fs').BigIntStats, matches: (bytes: Buffer) => boolean, mode?: number,
): void;

/** `matches` gets the bytes and the path of the isolated file, which still has the claim's identity. */
export function discardClaim(
  target: string, claim: import('node:fs').BigIntStats, matches: (bytes: Buffer, at: string) => boolean,
): void;

/** True on acknowledgment, or false after an error if the destination exists and the source is gone. */
export function moveThenCheck(source: string, destination: string): boolean;

export function isClaimRecoveryFolder(name: string): boolean;

export function retainClaimIn(
  target: string, claim: import('node:fs').BigIntStats, matches: (bytes: Buffer) => boolean,
  folder: string, name: string,
): void;

export function guardMovedFile<T>(
  settle: () => T,
  restore: () => boolean,
  onFailure: (error: unknown, restored: boolean, failedRestore?: { recovery: unknown }) => T,
): T;
