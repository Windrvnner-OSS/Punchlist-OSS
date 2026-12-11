import { redactedCause } from '../backend/requestDiagnostics';
import { withoutSecrets } from '../domain/errors';
import { fail, failureParts, invalid, type Failure } from '../domain/result';
import { signInAddressSecrets } from '../domain/signInAddress';
import { readSecret } from './prompt';
import { promptSinkOf } from './terminal';
import type { Context } from './main';

/** `login`: the key, or the pasted sign-in address, comes from a hidden prompt or a pipe, never an argument (#1739). */
export async function login(context: Context): Promise<number> {
  const { client, report, row, args } = context;
  const sso = args.booleans.has('sso');
  const callback = args.booleans.has('callback');
  const status = args.booleans.has('status');
  const logout = args.booleans.has('logout');
  if ([sso, callback, status, logout].filter(Boolean).length > 1) {
    return report.usage(row.name, 'Use one of --sso, --callback, --status or --logout.');
  }
  if (logout) {
    const result = await client.dispatch({ name: row.entries[0], input: { logout: true } });
    return report.show(row.name, null, result);
  }
  if (sso) return startAccountSignIn(context);
  if (callback) return submitSignInSecret(context, true);
  const result = await client.dispatch({ name: row.entries[0], input: { status: true } });
  if (status || !result.ok) return report.show(row.name, null, result);
  const methods = result.value.kind === 'action' ? result.value.data as { apiKey?: unknown; sso?: unknown } : undefined;
  if (methods?.apiKey === true) return submitSignInSecret(context, false);
  if (methods?.apiKey !== false || typeof methods.sso !== 'boolean') return report.show(row.name, null, result);
  if (methods.sso) return startAccountSignIn(context);
  return report.show(row.name, null, fail(invalid('No sign-in method is available.')));
}

async function submitSignInSecret({ deps, client, report, row }: Context, callback: boolean): Promise<number> {
  const label = callback ? 'Sign-in address: ' : 'API key: ';
  const prompt = promptSinkOf(deps.io, report.format);
  // a hidden key typed where nothing shows the prompt would be typed blind
  if (deps.io.stdin.isTTY && !prompt) {
    return report.usage(row.name, 'No terminal can show the prompt: pipe the key in, or run this at a terminal.');
  }
  const secret = await readSecret(deps.io.stdin, prompt ?? deps.io.stderr, label);
  if (!secret.ok) return report.show(row.name, null, secret);
  const input = callback ? { callback: secret.value } : { key: secret.value };
  const result = await client.dispatch({ name: row.entries[0], input });
  if (result.ok) return report.show(row.name, null, result);
  const secrets = callback ? signInAddressSecrets(secret.value) : [secret.value];
  return report.show(row.name, null, fail(redactedSignInFailure(result.error, secrets)));
}

function redactedSignInFailure(failure: Failure, secrets: string[]): Failure {
  const { kind, ...details } = failure;
  const { message, cause } = failureParts(failure);
  if ('cause' in details) delete details.cause;
  // A credential can match a schema key or classification. Only the details' data needs scrubbing.
  const cleaned = Object.fromEntries(Object.entries(details).map(([name, value]) =>
    [name, name === 'reason' ? value : redactedCause(value, secrets)]));
  return {
    ...cleaned,
    kind,
    message: withoutSecrets(message, secrets),
    ...(cause === undefined ? {} : { cause: withoutSecrets(cause, secrets) }),
  };
}

/** `login --sso`: starts the account sign-in; the link is in the result, the next step is said on stderr (#1739). */
async function startAccountSignIn(context: Context): Promise<number> {
  const { deps, client, report, row } = context;
  const result = await client.dispatch({ name: row.entries[0], input: { sso: true } });
  const link = result.ok ? (result.value as { data?: { link?: unknown } }).data?.link : undefined;
  if (typeof link === 'string') {
    deps.io.stderr.write('Open the link, approve, then run `punchlist login --callback` and paste the address.\n');
  }
  return report.show(row.name, null, result);
}
