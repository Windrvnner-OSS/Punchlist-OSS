import { z } from 'zod';
import { fail, notFound, ok, settled, type Result } from '../domain/result';
import { pasteSignInKey, readSignIn, startSignInSso } from './actions/signIn';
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
  StartSso: setupEntry(local, empty, ({ services }) => startSignInSso(services.signin)),
  UseApiKey: setupEntry(local, z.strictObject({ key: z.string() }), ({ services }, { key }) =>
    pasteSignInKey(services.signin, key)),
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
