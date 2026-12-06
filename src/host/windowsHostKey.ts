import { execFile } from 'node:child_process';
import { isAbsolute, join } from 'node:path/win32';

export const MAX_PROTECTED_KEY_BYTES = 4 * 1024;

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

export function windowsHostKey(operation: Operation, installId: string, bytes: Buffer, signal?: AbortSignal) {
  const { PSModulePath: _ignored, SystemRoot, ...environment } = process.env;
  if (!SystemRoot || !isAbsolute(SystemRoot)) throw new Error('Windows system directory is unavailable.');
  // #1884: Resolve the system binary directly, never from a shared working directory or shell search path.
  const program = join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise<Buffer>((resolve, reject) => {
    const failed = () => reject(new Error('Could not protect or read the local host record.'));
    const child = execFile(program, ['-NoProfile', '-NonInteractive', '-Command', keyScript(operation)], {
      env: { ...environment, SystemRoot },
      signal,
      timeout: 15_000,
      maxBuffer: Math.ceil(MAX_PROTECTED_KEY_BYTES / 3) * 4,
      windowsHide: true,
    }, (error, stdout) => {
      if (error) return failed();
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
