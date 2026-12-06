import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Start the OS URL handler without a command shell, and never echo the authorization address. */
export async function openSystemBrowser(address: string): Promise<void> {
  const url = new URL(address);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The sign-in address must be an HTTP or HTTPS URL.');
  }
  const [file, ...args] = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url.href]
    : process.platform === 'darwin' ? ['open', url.href] : ['xdg-open', url.href];
  try {
    await run(file, args, { windowsHide: true });
  } catch {
    throw new Error('The system browser could not be opened.');
  }
}
