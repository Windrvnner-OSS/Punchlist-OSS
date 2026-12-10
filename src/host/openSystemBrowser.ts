import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chained, withoutSecrets } from '../domain/errors';
import { signInAddressSecrets } from '../domain/signInAddress';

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
    throw chained('The system browser could not be opened', browserFailure(error, address, url));
  }
}

/** Keep only launcher diagnostics. The raw Error can carry the command, arguments, stdout and stderr. */
function browserFailure(error: unknown, address: string, url: URL): Error {
  const secrets = [url.href, ...signInAddressSecrets(address), ...url.searchParams.getAll('token')];
  const clean = (text: string) => withoutSecrets(
    text.replaceAll(url.href, '[address]').replaceAll(address, '[address]'), secrets,
  );
  const seen = new WeakMap<object, Error>();
  return safeLauncherCause(error, clean, seen);
}

function safeLauncherCause(value: unknown, clean: (text: string) => string, seen: WeakMap<object, Error>): Error {
  if (value === null || typeof value !== 'object') return new Error(clean(String(value)));
  const prior = seen.get(value);
  if (prior) return prior;
  const { cause, code, errno, syscall, provider, model } = value as NodeJS.ErrnoException & {
    provider?: string;
    model?: string;
  };
  const text = clean(launcherMessage(value));
  const copy = value instanceof AggregateError ? new AggregateError([], text) : new Error(text);
  seen.set(value, copy);
  if (cause !== undefined) copy.cause = safeLauncherCause(cause, clean, seen);
  if (copy instanceof AggregateError && value instanceof AggregateError) {
    copy.errors = value.errors.map((member: unknown) => safeLauncherCause(member, clean, seen));
  }
  return Object.assign(copy, {
    ...(typeof code === 'string' ? { code: clean(code) } : typeof code === 'number' ? { code } : {}),
    ...(typeof errno === 'number' ? { errno } : {}),
    ...(typeof syscall === 'string' ? { syscall: clean(syscall) } : {}),
    ...(typeof provider === 'string' ? { provider: clean(provider) } : {}),
    ...(typeof model === 'string' ? { model: clean(model) } : {}),
  });
}

/** execFile puts stderr in both a field and the generated nonzero-exit message. Keep neither raw copy. */
function launcherMessage(value: object): string {
  const { message, cmd, stderr } = value as { message?: unknown; cmd?: unknown; stderr?: unknown };
  if (typeof message !== 'string') return Object.prototype.toString.call(value);
  if (typeof cmd === 'string' && typeof stderr === 'string') {
    const command = `Command failed: ${cmd}`;
    if (message === `${command}\n${stderr}`) return command;
  }
  return message;
}
