/**
 * Signing in to Intelligence in the desktop app (decisions: "Intelligence sign-in"). Which provider, and which ways of
 * signing in are offered, come from the control file: models.service, signIn.sso and signIn.apiKey. On screen it is
 * only ever "Intelligence sign-in", never the vendor's name.
 *
 * Single sign-on on North (with north.ssoSite set): the North instance opens in the app's own sign-in window,
 * on a session of its own, and the person signs in there as they would in a browser. Every second the window's cookies
 * are looked at; the first one from the exact SSO site that is a JWT and not expired (pickSsoToken in ./token.ts)
 * becomes the bearer token, and the window closes. The window opens at launch when no token is held, whenever the
 * provider refuses the token or it runs out (every 8 hours), and when the person asks (Settings). A refused SSO token is
 * never taken again and its cookie is removed, so the SSO page asks for a fresh sign-in; after three quick refusals the
 * window stops opening by itself and Settings says single sign-on did not work (ssoTries in ./token.ts).
 *
 * The API key or developer token is pasted in Settings and checked by the selected provider. The opt-in live tests
 * can supply a key through PUNCHLIST_AI_KEY (envKey in ./model.ts).
 *
 * Calls to the model wait while nobody is signed in and carry on after (src/backend/signInToken.ts). The token is kept
 * encrypted on this PC (./token.ts), one file per provider, never logged and never in the shared folder.
 */
import { type BrowserWindow, safeStorage } from 'electron';
import { ok, fail } from '../domain/result';
import { tokenHolder, jwtExpiry, type Credential, type TokenHolder } from '../backend/signInToken';
import type { AiSignIn } from '../ports';
import type { ModelProvider } from '../control';
import { pastedKey, validateKey, type KeyProbe } from '../backend/keyCheck';
import type { BrowserSignIn } from './oauth';
import { ssoTries, tokenFile } from './token';
import { browserSignInPrompt, northSignInPrompt } from './signInWindows';
import { sessionFile } from './chatgptSession';

const CREDENTIAL_FILE_PREFIX = 'punchlist-credential-v1\n';

export interface SignInOptions {
  provider: ModelProvider;
  /** Browser-mediated OAuth or IAM Identity Center sign-in, and the deployment it belongs to. */
  browserSignIn?: (io: BrowserSignIn) => Promise<Credential>;
  binding?: string;
  /** North's address and SSO site (control: models.address, north.ssoSite) */
  address: string; ssoSite: string;
  /** which ways of signing in are offered (control: signIn.sso, signIn.apiKey) */
  sso: boolean; apiKey: boolean;
  /** this PC's own folder, where the token is kept */
  dir: string;
  /** a key to use when none has been entered on this PC (the environment's, for testing on Claude) */
  fallback?: string;
  parent: () => BrowserWindow | null;
  /** the model service on a token of its own, to check a pasted key before it is taken (ModelService.checkSignIn) */
  probe?: KeyProbe;
}

export function aiSignIn(o: SignInOptions) {
  const kept = keptSignIn(o);
  const sso = o.sso && (!!o.browserSignIn || (o.provider === 'north' && !!o.ssoSite && !!o.address));
  let current = kept.saved.credential ?? (o.fallback ? { token: o.fallback, kind: 'apiKey' as const } : undefined);
  let ever = !!current || kept.saved.completed;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const tries = ssoTries();
  const north = northSignInPrompt(o, tries.usable, (token) => {
    tries.took(token);
    use({ token, kind: 'sso' });
  });
  const browser = browserSignInPrompt(o.browserSignIn, (credential) => {
    if (!tries.usable(credential.token)) return false;
    tries.took(credential.token, Date.now(), credential.expiresAt);
    use(credential);
    return true;
  }, { account: o.provider === 'chatgpt', rearm: () => holder.tryAgain() });
  const open = () => {
    if (sso) (o.browserSignIn ? browser : north).open();
  };
  const holder = tokenHolder({ token: current?.token, details: current, needed: () => {
    current = undefined;
    if (ever) kept.clear();
    if (firstSetup() || browser.recovering()) return;
    if (tries.signedOut()) open();
    else {
      north.close();
      holder.giveUp();
    }
  } });
  const firstSetup = () => !ever && !holder.signedIn();

  function use(credential: Credential, persist = true) {
    current = credential;
    if (persist) kept.write(credential);
    ever = true;
    holder.set(credential.token, credential);
    clearTimeout(expiry);
    if (sso) expiry = atExpiry(credential, () => {
      if (current === credential && !holder.signedIn()) holder.refused(credential.token);
    });
  }

  return {
    holder, sso, service: signInService(o, { holder, firstSetup, use }, { browser, north, tries, open, sso }),
    start() {
      if (current && holder.signedIn()) use(current, false);
      else if (!firstSetup()) open();
    },
    prompting: () => browser.active() || north.active(),
    close() {
      browser.close();
      clearTimeout(expiry);
      north.destroy();
    },
  };
}

interface SignInState {
  holder: TokenHolder;
  firstSetup: () => boolean;
  use: (credential: Credential) => void;
}

interface SignInPrompts {
  browser: ReturnType<typeof browserSignInPrompt>;
  north: ReturnType<typeof northSignInPrompt>;
  tries: ReturnType<typeof ssoTries>;
  open: () => void;
  sso: boolean;
}

/** The same per-instance credentials and prompts are shared by the service, startup and renewal. */
function signInService(o: SignInOptions, state: SignInState, prompts: SignInPrompts): AiSignIn {
  const { holder, firstSetup, use } = state;
  const { browser, north, tries, open, sso } = prompts;
  return {
    async status() {
      const signedIn = holder.signedIn();
      const failed = !signedIn && sso && (tries.gaveUp() || browser.failed());
      const problem = o.apiKey ? 'Single sign-on did not work. Use an API key.' : 'Single sign-on did not work.';
      const revision = holder.revision();
      const flags = { signedIn, sso, apiKey: o.apiKey, firstSetup: firstSetup(), revision };
      return ok({ ...flags, ...(failed ? { problem } : {}) });
    },
    async signIn() {
      if (!sso) return fail({ kind: 'failed', message: 'Single sign-on is not set up.' });
      // The system browser cannot tell us when someone closes its tab. An explicit retry supersedes that attempt.
      browser.cancel();
      tries.reset();
      holder.tryAgain();
      open();
      return ok(undefined);
    },
    async paste(token: string) {
      const key = await pastedKey(token, { apiKey: o.apiKey, validate: (key) => validateKey(key, o.probe) });
      if (!key.ok) return key;
      browser.cancel();
      north.close();
      tries.reset();
      use({ token: key.value, kind: 'apiKey' });
      return ok(undefined);
    },
  };
}

function atExpiry(credential: Credential, expire: () => void) {
  const at = credential.expiresAt ?? jwtExpiry(credential.token);
  if (at === null) return undefined;
  // setTimeout accepts at most about 24 days. A later model call also checks the actual credential deadline.
  return setTimeout(expire, Math.min(Math.max(at - Date.now(), 0) + 100, 2 ** 31 - 1));
}

/** Electron's encryption for this Windows user */
const thisUser = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (value: string) => safeStorage.encryptString(value),
  decrypt: (bytes: Buffer) => safeStorage.decryptString(bytes),
};

/** where the ChatGPT account sign-in keeps its host id, client id and refresh token (#1739) */
export const chatgptSession = (dir: string) => sessionFile(dir, thisUser);

function keptSignIn(o: SignInOptions) {
  const kept = tokenFile(o.dir, thisUser, `${o.provider}-token.bin`);
  return {
    saved: readSignIn(kept.read(), o),
    write(credential: Credential) {
      kept.write(CREDENTIAL_FILE_PREFIX + JSON.stringify({ ...credential, binding: o.binding }));
    },
    clear() {
      kept.write(CREDENTIAL_FILE_PREFIX + JSON.stringify({ binding: o.binding, completed: true }));
    },
  };
}

interface SavedSignIn { completed: boolean; credential?: Credential }

function readSignIn(saved: string, o: SignInOptions): SavedSignIn {
  if (!saved.startsWith(CREDENTIAL_FILE_PREFIX)) return { completed: false };
  const record = storedSignIn(saved.slice(CREDENTIAL_FILE_PREFIX.length));
  if (!record) return { completed: false };
  // A settings change can invalidate the credential while the person still needs read-only access to the records.
  if (!('token' in record) || record.binding !== o.binding) return { completed: true };
  const { token, kind, expiresAt } = record;
  const enabled = kind === 'sso' ? o.sso : o.apiKey;
  return { completed: true, credential: enabled ? { token, kind, expiresAt } : undefined };
}

type StoredSignIn = { binding?: string } & (Credential | { completed: true });

function storedSignIn(saved: string): StoredSignIn | undefined {
  try {
    const value = JSON.parse(saved) as Partial<Credential> & { binding?: string; completed?: boolean };
    if (value.completed === true) return { completed: true, binding: value.binding };
    if (typeof value.token !== 'string' || !value.token) return undefined;
    if (value.expiresAt !== undefined && !Number.isFinite(value.expiresAt)) return undefined;
    if (value.kind !== 'sso' && value.kind !== 'apiKey') return undefined;
    return { token: value.token, kind: value.kind, expiresAt: value.expiresAt, binding: value.binding };
  } catch { return undefined; }
}
