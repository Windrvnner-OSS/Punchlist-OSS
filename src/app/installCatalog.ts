import { z } from 'zod';
import { SERVICE } from '../control';
import { fail, notFound, ok, settled, type Failure, type Result } from '../domain/result';
import type { AiSignIn, SignInStatus } from '../ports';
import { scopedEntry, type CatalogScope } from './catalogPolicy';
import {
  startupConnection, type InstallServices, type SharedFolderActions, type SignInActions, type StartupConnection,
} from './connection';
import type { ActionOutcome, CatalogRequest } from './dispatchCatalog';
import { replaceWindowFolder } from './folderReplacement';
import type { Store } from './store';

type Dispatch = (request: CatalogRequest) => Promise<Result<ActionOutcome>>;
type Advance = Parameters<typeof startupConnection>[2];

interface SetupContext {
  services: InstallServices;
  dispatch: Dispatch;
  startup?: { hasRepository: boolean; advance: Advance };
  store?: Store;
}

const empty = z.strictObject({});
const local = ['install', 'window'] as const;
const unavailable = () => fail(notFound('Action is not available'));

// Sign-in results cross the catalog without provider diagnostics or credential-bearing metadata.
function safeSignInFailure(kind: Failure['kind'], message: string) {
  return fail({ kind, message });
}

function safeSignIn<T>(
  run: () => Promise<Result<T>>,
  message: (kind: Failure['kind']) => string,
) {
  return settled(async () => {
    const result = await run();
    return result.ok ? result : safeSignInFailure(result.error.kind, message(result.error.kind));
  }, () => safeSignInFailure('failed', message('failed')));
}

async function submitSignIn(run: () => Promise<Result<void>>, message: (kind: Failure['kind']) => string) {
  const result = await safeSignIn(run, message);
  return result.ok ? ok(undefined) : result;
}

function statusProblem(sso: boolean, apiKey: boolean) {
  if (!sso) return {};
  return { problem: apiKey ? 'Single sign-on did not work. Use an API key.' : 'Single sign-on did not work.' };
}

async function readSignIn(signin: AiSignIn | undefined): Promise<Result<SignInStatus>> {
  if (!signin) return unavailable();
  const result = await safeSignIn(() => signin.status(), () => 'Sign-in status could not be read.');
  if (!result.ok) return result;
  const { signedIn, firstSetup, sso, apiKey, problem } = result.value;
  return ok({ signedIn, firstSetup, sso, apiKey, ...(problem ? statusProblem(sso, apiKey) : {}) });
}

function keyFailure(kind: Failure['kind']) {
  if (kind === 'invalid') return `${SERVICE} didn’t accept that key.`;
  if (kind === 'unreachable') return `${SERVICE} can’t be reached.`;
  return `${SERVICE} couldn’t check that key.`;
}

const setupEntry = <Input, Data>(
  scopes: readonly CatalogScope[], input: z.ZodType<Input>,
  run: (context: SetupContext, input: Input) => Promise<Result<Data>>,
) => scopedEntry(scopes, input, run);

const setup = {
  StartInstall: setupEntry(['install'], empty, async ({ services, dispatch, startup }) => {
    if (!startup) return unavailable();
    return ok(startupConnection(connectedServices(services, dispatch), startup.hasRepository, startup.advance));
  }),
  SignInStatus: setupEntry(local, empty, ({ services }) => readSignIn(services.signin)),
  StartSso: setupEntry(local, empty, async ({ services: { signin } }) =>
    signin ? submitSignIn(() => signin.signIn(), () => 'Single sign-on did not work.') : unavailable()),
  UseApiKey: setupEntry(local, z.strictObject({ key: z.string() }), async ({ services: { signin } }, { key }) =>
    signin ? submitSignIn(() => signin.paste(key), keyFailure) : unavailable()),
  SharedFolderStatus: setupEntry(local, empty, async ({ services: { place } }) =>
    place ? settled(() => place.get()) : unavailable()),
  PickSharedFolder: setupEntry(local, empty, async ({ services: { place } }) =>
    place ? settled(() => place.pick()) : unavailable()),
  UseSharedFolder: setupEntry(local, z.strictObject({ path: z.string() }), async ({ services, store }, { path }) => {
    const { place } = services;
    return place ? replaceWindowFolder(store, () => place.use(path)) : unavailable();
  }),
  SignInFromNotice: setupEntry(['window'], empty, async ({ store, services, dispatch }) => {
    if (!store) return unavailable();
    const { signin } = store.get();
    if (!signin?.sso || signin.apiKey || !services.signin) {
      store.ui({ settings: true });
    } else {
      const result = await setupResult(dispatch, 'StartSso', {});
      if (!result.ok) store.toast(result.error.message, 'warn');
    }
    return ok(null);
  }),
};

export function dispatchSetup(scope: CatalogScope, context: SetupContext, request: CatalogRequest) {
  if (!Object.hasOwn(setup, request.name)) return undefined;
  return setup[request.name as keyof typeof setup](scope, context, request.input);
}

type SetupName = keyof typeof setup;
type SetupData<Name extends SetupName> = Extract<
  Awaited<ReturnType<(typeof setup)[Name]>>,
  { ok: true }
>['value']['data'];

async function setupResult<Name extends SetupName>(
  dispatch: Dispatch, name: Name, input: object,
): Promise<Result<SetupData<Name>>> {
  const outcome = await dispatch({ name, input });
  if (!outcome.ok) return outcome;
  if (outcome.value.kind !== 'action') return unavailable();
  // The scoped registration supplies the data type for this request name.
  return ok(outcome.value.data as SetupData<Name>);
}

export function connectedServices(
  services: InstallServices, dispatch: Dispatch,
): Parameters<typeof startupConnection>[0] {
  const signin: SignInActions | undefined = services.signin && {
    methods: services.signin.methods,
    status: () => setupResult(dispatch, 'SignInStatus', {}),
    startSso: () => setupResult(dispatch, 'StartSso', {}),
    paste: (key) => setupResult(dispatch, 'UseApiKey', { key }),
  };
  const place: SharedFolderActions | undefined = services.place && {
    get: () => setupResult(dispatch, 'SharedFolderStatus', {}),
    pick: () => setupResult(dispatch, 'PickSharedFolder', {}),
    use: (path) => setupResult(dispatch, 'UseSharedFolder', { path }),
  };
  return { signin, place };
}

export function startInstall(
  services: InstallServices, hasRepository: boolean, advance: Advance,
): Promise<Result<StartupConnection>> {
  const dispatch: Dispatch = async (request) =>
    dispatchSetup('install', { services, dispatch, startup: { hasRepository, advance } }, request) ?? unavailable();
  return setupResult(dispatch, 'StartInstall', {});
}
