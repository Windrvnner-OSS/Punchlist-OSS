import type { ChildProcess } from 'node:child_process';

/** Capture the result only after the child and its stdio have closed, including after an abort or spawn error. */
export function captureProviderCli(child: ChildProcess) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    let failure: Error | undefined;
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.once('error', (error) => { failure = error; });
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.once('close', (code) => {
      if (failure) reject(failure);
      else resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}
