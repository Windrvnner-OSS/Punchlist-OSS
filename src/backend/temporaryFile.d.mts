export function temporaryFileName(target: string, extension?: string): string;
export function replaceFile(target: string, data: string | Buffer, options?: {
  mode?: number;
  place?: (temporary: string, target: string) => void;
  attempt?: (step: () => void) => void;
}): void;
export function temporaryFileTarget(file: string): string;
