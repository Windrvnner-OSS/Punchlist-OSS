import { execFile } from 'node:child_process';
import { basename } from 'node:path/win32';
import { promisify } from 'node:util';

const run = promisify(execFile);

// #1739: Node creates a pipe with the default descriptor, which lets Everyone and anonymous callers connect. Replace it
// with one explicit entry for the current user and a denial for network logons. Windows PowerShell and .NET ship with
// Windows, so nothing is added.
export const RESTRICT_SCRIPT = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$rights = [System.IO.Pipes.PipeAccessRights]'ReadData, WriteData, ChangePermissions, ReadPermissions'
$pipe = [System.IO.Pipes.NamedPipeClientStream]::new('.', $env:PUNCHLIST_PIPE_NAME, $rights,
  [System.IO.Pipes.PipeOptions]::None, [System.Security.Principal.TokenImpersonationLevel]::Identification,
  [System.IO.HandleInheritability]::None)
try {
  $pipe.Connect(5000)
  $security = [System.IO.Pipes.PipeSecurity]::new()
  $security.SetAccessRuleProtection($true, $false)
  # A network logon of the same account carries the user's SID too, so deny it by name first.
  $network = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-2')
  $security.AddAccessRule([System.IO.Pipes.PipeAccessRule]::new($network, 'FullControl', 'Deny'))
  $security.AddAccessRule([System.IO.Pipes.PipeAccessRule]::new($sid, 'FullControl', 'Allow'))
  $pipe.SetAccessControl($security)
} finally {
  $pipe.Dispose()
}
`;

const RESTRICT_TIMEOUT_MS = 15_000;
const FAILED = 'Restricting the local pipe to the current user';

/**
 * The reason PowerShell failed, which the bare "Command failed" message of a child process leaves out: a deadline kill,
 * the exit code with what it printed, or the original message when it never started. The original error is the cause.
 */
export function pipeRestrictionFailure(error: unknown, timeoutMs: number): Error {
  const failure = error as { killed?: boolean; code?: unknown; stderr?: unknown; message?: string };
  const printed = typeof failure.stderr === 'string' ? failure.stderr.trim() : '';
  const reason = failure.killed
    ? `timed out after ${timeoutMs / 1000} s`
    : typeof failure.code === 'number'
      ? `failed (exit code ${failure.code})${printed ? `: ${printed}` : ''}`
      : `failed: ${failure.message ?? String(error)}`;
  return new Error(`${FAILED} ${reason}`, { cause: error });
}

export async function restrictPipeToCurrentUser(endpoint: string): Promise<void> {
  // A parent shell can leave a module path that Windows PowerShell cannot load its own types from.
  const { PSModulePath: _ignored, ...environment } = process.env;
  try {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', RESTRICT_SCRIPT], {
      env: { ...environment, PUNCHLIST_PIPE_NAME: basename(endpoint) },
      timeout: RESTRICT_TIMEOUT_MS,
      windowsHide: true,
    });
  } catch (error) {
    throw pipeRestrictionFailure(error, RESTRICT_TIMEOUT_MS);
  }
}
