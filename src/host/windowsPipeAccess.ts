import { execFile, type ToolExecFile } from '../backend/toolProcess';
import { basename } from 'node:path/win32';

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
  const failure = error as { killed?: boolean; code?: unknown; signal?: string; stderr?: unknown; message?: string };
  const printed = typeof failure.stderr === 'string' ? failure.stderr.trim() : '';
  // Node kills a child at its deadline with `killed` set and no exit code; any other signal came from outside
  const atDeadline = failure.killed && failure.code == null;
  let reason = `failed: ${failure.message ?? String(error)}`;
  if (atDeadline) reason = `timed out after ${timeoutMs / 1000} s`;
  else if (failure.signal) reason = `failed: stopped by ${failure.signal}`;
  else if (typeof failure.code === 'number') {
    reason = `failed (exit code ${failure.code})${printed ? `: ${printed}` : ''}`;
  }
  return new Error(`${FAILED} ${reason}`, { cause: error });
}

export async function restrictPipeToCurrentUser(endpoint: string, run: ToolExecFile = execFile): Promise<void> {
  // A parent shell can leave a module path that Windows PowerShell cannot load its own types from.
  const { PSModulePath: _ignored, ...environment } = process.env;
  try {
    await new Promise<void>((resolve, reject) => {
      run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', RESTRICT_SCRIPT], {
        env: { ...environment, PUNCHLIST_PIPE_NAME: basename(endpoint) },
        timeout: RESTRICT_TIMEOUT_MS,
        windowsHide: true,
      }, (error, stdout, stderr) => {
        // Keep the same diagnostic fields as Node's promisified execFile.
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve();
      });
    });
  } catch (error) {
    throw pipeRestrictionFailure(error, RESTRICT_TIMEOUT_MS);
  }
}
