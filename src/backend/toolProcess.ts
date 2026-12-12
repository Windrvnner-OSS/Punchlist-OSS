import type { ChildProcess, ExecFileException, ExecFileOptions } from 'node:child_process';

// Native defaults for bounded local host and process-identity tools.
export { execFile, execFileSync } from 'node:child_process';
export type { ExecFileException } from 'node:child_process';

export type ToolCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void;
export type ToolExecFile = (
  file: string, args: string[], options: ExecFileOptions & { encoding?: 'utf8' }, callback: ToolCallback,
) => ChildProcess;
