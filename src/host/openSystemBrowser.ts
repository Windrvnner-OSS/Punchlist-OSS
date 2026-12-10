import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { errorChainText, errorText } from '../domain/result';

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
  } catch (error) {
    // the launcher's own error is kept as the cause (Decision: No error is thrown away); the address carries the
    // sign-in state, so it is replaced in the text
    const redact = (text: string) => text.replaceAll(url.href, '[address]').replaceAll(address, '[address]');
    const text = redact(errorText(error));
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const cause = Object.assign(new Error(redact(errorChainText(error))), { code });
    throw new Error(`The system browser could not be opened: ${text}`, { cause });
  }
}
