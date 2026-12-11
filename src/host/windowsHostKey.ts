import { type ExecFileException, execFile, type ToolExecFile } from '../backend/toolProcess';
import { isAbsolute, join } from 'node:path/win32';

export const MAX_PROTECTED_KEY_BYTES = 4 * 1024;
/** How long reading the key may take: the PowerShell child, and the whole local read around it. */
export const KEY_RUN_MS = 15_000;

type Operation = 'Protect' | 'Unprotect';

function keyScript(operation: Operation) {
  return `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$install = [Text.Encoding]::UTF8.GetBytes([Console]::ReadLine())
$inputBytes = [Convert]::FromBase64String([Console]::ReadLine())
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
$outputBytes = [System.Security.Cryptography.ProtectedData]::${operation}($inputBytes, $install, $scope)
[Console]::Write([Convert]::ToBase64String($outputBytes))
`;
}

// #1884: Describe a failed run by exit code, signal, timeout or start failure only. The error's own message can
// carry the subprocess's output, which may hold key material, so it is never copied.
function runFailure(error: ExecFileException) {
  const parts = [`Could not protect or read the local host record (PowerShell`];
  const details: string[] = [];
  if (typeof error.code === 'number') details.push(`exit code ${error.code}`);
  if (typeof error.code === 'string') {
    const didNotStart = error.code === 'ENOENT' || error.code === 'EACCES';
    details.push(`${didNotStart ? 'start failure' : 'error'} ${error.code}`);
  }
  if (error.signal) details.push(`signal ${error.signal}`);
  if (error.killed) details.push('timed out or was stopped');
  parts.push(details.length ? `: ${details.join(', ')})` : ')');
  return new Error(parts.join(''));
}

export function windowsHostKey(
  operation: Operation, installId: string, bytes: Buffer, signal?: AbortSignal, run: ToolExecFile = execFile,
) {
  const { PSModulePath: _ignored, SystemRoot, ...environment } = process.env;
  if (!SystemRoot || !isAbsolute(SystemRoot)) throw new Error('Windows system directory is unavailable.');
  // #1884: Resolve the system binary directly, never from a shared working directory or shell search path.
  const program = join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise<Buffer>((resolve, reject) => {
    const failed = (cause?: NodeJS.ErrnoException) =>
      reject(new Error(`Could not protect or read the local host record${cause?.code ? ` (error ${cause.code})` : ''}.`));
    const child = run(program, ['-NoProfile', '-NonInteractive', '-Command', keyScript(operation)], {
      env: { ...environment, SystemRoot },
      signal,
      timeout: KEY_RUN_MS,
      maxBuffer: Math.ceil(MAX_PROTECTED_KEY_BYTES / 3) * 4,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) return reject(runFailure(error));
      const decoded = Buffer.from(stdout, 'base64');
      if (!decoded.length || decoded.length > MAX_PROTECTED_KEY_BYTES || decoded.toString('base64') !== stdout) {
        return failed();
      }
      resolve(decoded);
    });
    // #1884: Key material crosses only the process pipes. Never surface subprocess errors or output.
    child.stdin?.on('error', failed);
    child.stdin?.end(`${installId}\n${bytes.toString('base64')}\n`);
  });
}
