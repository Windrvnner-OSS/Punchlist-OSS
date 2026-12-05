import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import path from 'node:path';

/** A credential cipher scoped to the signed-in PC user. */
export interface Crypt {
  available(): boolean;
  encrypt(text: string): Buffer;
  decrypt(bytes: Buffer): string;
}
type Run = (file: string, args: string[], options: SpawnSyncOptionsWithStringEncoding) => SpawnSyncReturns<string>;

function dpapi(
  direction: 'Protect' | 'Unprotect', bytes: Buffer, run: Run,
): Buffer {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    `$result = [System.Security.Cryptography.ProtectedData]::${direction}($inputBytes, $null, $scope)`,
    '[Console]::Out.Write([Convert]::ToBase64String($result))',
  ].join('\n');
  const shell = path.win32.join(
    process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
  );
  // DPAPI receives the input over stdin. Credentials never appear in a process argument or stderr.
  const child = run(shell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    input: bytes.toString('base64'), encoding: 'utf8', windowsHide: true,
  });
  if (child.status !== 0 || !child.stdout) throw new Error('The Windows user credential store is unavailable.');
  return Buffer.from(child.stdout, 'base64');
}

export function userCrypt(platform = process.platform, run: Run = spawnSync): Crypt {
  return {
    available: () => platform === 'win32',
    encrypt: (text) => dpapi('Protect', Buffer.from(text, 'utf8'), run),
    decrypt: (bytes) => dpapi('Unprotect', bytes, run).toString('utf8'),
  };
}
