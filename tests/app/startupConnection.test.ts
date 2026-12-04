// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SharedFolderConnection, SignInConnection, sharedFolderOffer, startupConnection,
} from '../../src/app/connection';
import { fail, ok, type Result } from '../../src/domain/result';
import type { AiSignIn, SharedFolderStatus, SharedPlace, SignInStatus } from '../../src/ports';

const signedOut: SignInStatus = { signedIn: false, sso: true, apiKey: true, firstSetup: true };
const signedIn: SignInStatus = { ...signedOut, signedIn: true, firstSetup: false };
const team = String.raw`C:\Users\Avery\OneDrive - Alder Lane\Punchlist`;
const otherTeam = String.raw`C:\Users\Avery\OneDrive - Westfield Partners\Punchlist`;
const manual = String.raw`Z:\Alder Lane\Transaction Services\Punchlist`;
const searching: SharedFolderStatus = { path: null, found: [], suggested: team };

function signInPort() {
  return {
    status: vi.fn<AiSignIn['status']>().mockResolvedValue(ok(signedOut)),
    startSso: vi.fn<AiSignIn['signIn']>().mockResolvedValue(ok(undefined)),
    paste: vi.fn<AiSignIn['paste']>().mockResolvedValue(ok(undefined)),
  };
}

function pendingSignInStatus() {
  let resolve!: (result: Result<SignInStatus>) => void;
  const promise = new Promise<Result<SignInStatus>>((done) => { resolve = done; });
  return { promise, resolve };
}

function folderPort() {
  return {
    get: vi.fn<SharedPlace['get']>().mockResolvedValue(ok(searching)),
    pick: vi.fn<SharedPlace['pick']>().mockResolvedValue(ok(null)),
    use: vi.fn<SharedPlace['use']>().mockResolvedValue(ok(undefined)),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('desktop startup', () => {
  it('shows first sign-in before folder setup and releases a ready repository once', async () => {
    const signin = signInPort();
    const place = folderPort();
    const advance = vi.fn();
    const startup = await startupConnection({ signin, place }, true, advance);
    expect(startup.stage).toBe('signin');
    if (startup.stage !== 'signin') throw new Error('Expected Sign In');
    const stop = startup.form.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(startup.form.get().status).toEqual(signedOut);
    expect(place.get).not.toHaveBeenCalled();
    expect(advance).not.toHaveBeenCalled();

    signin.status.mockResolvedValue(ok({ ...signedOut, firstSetup: false }));
    await vi.advanceTimersByTimeAsync(6000);
    expect(advance).toHaveBeenCalledExactlyOnceWith({ stage: 'ready' });
    stop();
  });

  it('advances once when a key is accepted during handoff from an established account', async () => {
    const signin = signInPort();
    const advance = vi.fn();
    const startup = startupConnection({ signin }, true, advance);
    if (startup.stage !== 'signin') throw new Error('Expected Sign In');
    const stop = startup.form.start();
    await vi.advanceTimersByTimeAsync(0);
    let accept!: (result: Result<void>) => void;
    signin.paste.mockReturnValueOnce(new Promise((resolve) => { accept = resolve; }));
    startup.form.setKey('stand-in key');
    const pending = startup.form.useKey();
    signin.status.mockResolvedValue(ok({ ...signedOut, firstSetup: false }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(advance).toHaveBeenCalledOnce();

    signin.status.mockResolvedValue(ok(signedIn));
    accept(ok(undefined));
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(advance).toHaveBeenCalledExactlyOnceWith({ stage: 'ready' });
    stop();
  });

  it('opens Connect without a repository when optional sign-in is absent', async () => {
    expect((await startupConnection({ place: folderPort() }, false, vi.fn())).stage).toBe('connect');
    expect((await startupConnection({}, true, vi.fn())).stage).toBe('ready');
  });

  it.each(['rejects', 'stalls'])('keeps Sign In polling when initial status %s', async (failure) => {
    const signin = signInPort();
    const place = folderPort();
    const first = pendingSignInStatus();
    const advance = vi.fn();
    if (failure === 'rejects') signin.status.mockRejectedValueOnce(new Error('Bridge unavailable'));
    else signin.status.mockReturnValueOnce(first.promise);
    let stage: Awaited<ReturnType<typeof startupConnection>> | undefined;
    const startup = startupConnection({ signin, place }, false, advance);
    void Promise.resolve(startup).then((value) => { stage = value; });
    await vi.advanceTimersByTimeAsync(0);
    expect(stage?.stage).toBe('signin');
    if (stage?.stage !== 'signin') throw new Error('Expected Sign In');
    const stop = stage.form.start();
    await vi.advanceTimersByTimeAsync(1999);
    expect(stage.form.get()).toMatchObject({ status: null, statusReadFailed: failure === 'rejects' });
    expect(advance).not.toHaveBeenCalled();
    expect(signin.status).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(stage.form.get().status).toEqual(signedOut);
    expect(place.get).not.toHaveBeenCalled();
    signin.status.mockResolvedValue(ok(signedIn));
    await vi.advanceTimersByTimeAsync(2000);
    first.resolve(ok(signedOut));
    await vi.advanceTimersByTimeAsync(4000);
    expect(advance).toHaveBeenCalledExactlyOnceWith({ stage: 'connect', form: expect.any(SharedFolderConnection) });
    stop();
  });
});

describe('sign-in connection', () => {
  it('keeps the key on a failure and checks the new status immediately after accepting a retry', async () => {
    const signin = signInPort();
    const onSignedIn = vi.fn();
    const form = new SignInConnection(signin, onSignedIn);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(0);
    const key = 'Alder Lane acceptance stand-in';
    form.setKey(key);
    signin.paste.mockResolvedValueOnce(fail({ kind: 'unreachable', message: 'Intelligence can’t be reached.' }));
    await form.useKey();
    expect(form.get()).toMatchObject({ key, busy: false, error: { away: true } });
    form.cancel();
    expect(form.get().key).toBe(key);
    signin.status.mockResolvedValue(ok(signedIn));
    await form.useKey();
    expect(signin.paste.mock.calls).toEqual([[key], [key]]);
    expect(form.get()).toMatchObject({ key: '', busy: false, error: null, status: signedIn });
    expect(onSignedIn).toHaveBeenCalledOnce();
    stop();
  });

  it('observes single sign-on through a stalled poll and ignores outstanding replies after handoff', async () => {
    const signin = signInPort();
    const stalled = pendingSignInStatus();
    const next = pendingSignInStatus();
    const last = pendingSignInStatus();
    signin.status.mockResolvedValueOnce(ok(signedOut))
      .mockReturnValueOnce(stalled.promise)
      .mockReturnValueOnce(next.promise)
      .mockReturnValueOnce(last.promise);
    const onSignedIn = vi.fn();
    const form = new SignInConnection(signin, onSignedIn);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(2000);
    await form.signIn();
    expect(signin.startSso).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(4000);
    expect(signin.status).toHaveBeenCalledTimes(4);
    expect(onSignedIn).not.toHaveBeenCalled();
    next.resolve(ok(signedIn));
    await vi.advanceTimersByTimeAsync(0);
    expect(onSignedIn).toHaveBeenCalledOnce();
    stalled.resolve(ok(signedOut));
    last.resolve(ok(signedOut));
    await vi.advanceTimersByTimeAsync(6000);
    expect(form.get().status).toEqual(signedIn);
    expect(onSignedIn).toHaveBeenCalledOnce();
    expect(signin.status).toHaveBeenCalledTimes(4);
    stop();
  });

  it('accepts a valid status when every scheduled SSO status reply is slower than the polling interval', async () => {
    const signin = signInPort();
    const onSignedIn = vi.fn();
    const form = new SignInConnection(signin, onSignedIn);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(0);
    await form.signIn();
    signin.status.mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve(ok(signedIn)), 14000);
    }));

    await vi.advanceTimersByTimeAsync(16000);
    expect(form.get().status).toEqual(signedIn);
    expect(onSignedIn).toHaveBeenCalledOnce();
    const requestsAtHandoff = signin.status.mock.calls.length;
    await vi.advanceTimersByTimeAsync(16000);
    expect(signin.status).toHaveBeenCalledTimes(requestsAtHandoff);
    expect(onSignedIn).toHaveBeenCalledOnce();
    stop();
  });

  it('keeps a newer status when an earlier poll replies out of order', async () => {
    const signin = signInPort();
    const older = pendingSignInStatus();
    const current = { ...signedOut, problem: 'Single sign-on did not work. Use an API key.' };
    signin.status.mockResolvedValueOnce(ok(signedOut))
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(ok(current));
    const onSignedIn = vi.fn();
    const form = new SignInConnection(signin, onSignedIn);
    const stop = form.start();

    await vi.advanceTimersByTimeAsync(4000);
    expect(form.get().status).toEqual(current);
    older.resolve(ok(signedIn));
    await vi.advanceTimersByTimeAsync(0);
    expect(form.get().status).toEqual(current);
    expect(onSignedIn).not.toHaveBeenCalled();
    stop();
  });

  it('advances immediately after an accepted key even when an old status poll has stalled', async () => {
    const signin = signInPort();
    let finish!: (value: Result<SignInStatus>) => void;
    const staleStatus = new Promise<Result<SignInStatus>>((resolve) => { finish = resolve; });
    signin.status.mockResolvedValueOnce(ok(signedOut)).mockReturnValueOnce(staleStatus);
    const onSignedIn = vi.fn();
    const form = new SignInConnection(signin, onSignedIn);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(signin.status).toHaveBeenCalledTimes(2);

    signin.status.mockResolvedValue(ok(signedIn));
    form.setKey('alder-lane-stand-in');
    const submitted = form.useKey();
    await vi.advanceTimersByTimeAsync(0);
    expect(signin.status).toHaveBeenCalledTimes(3);
    expect(onSignedIn).toHaveBeenCalledOnce();

    finish(ok(signedOut));
    await submitted;
    await vi.advanceTimersByTimeAsync(4000);
    expect(form.get().status).toEqual(signedIn);
    expect(signin.status).toHaveBeenCalledTimes(3);
    expect(onSignedIn).toHaveBeenCalledOnce();
    stop();
  });

  it('resumes polling when the immediate key confirmation is unreachable', async () => {
    const signin = signInPort();
    const superseded = pendingSignInStatus();
    const confirmation = pendingSignInStatus();
    const replacement = pendingSignInStatus();
    signin.status.mockResolvedValueOnce(ok(signedOut))
      .mockReturnValueOnce(superseded.promise)
      .mockReturnValueOnce(confirmation.promise)
      .mockReturnValueOnce(replacement.promise);
    const onSignedIn = vi.fn();
    const form = new SignInConnection(signin, onSignedIn);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(signin.status).toHaveBeenCalledTimes(2);

    form.setKey('alder-lane-stand-in');
    await form.useKey();
    expect(signin.status).toHaveBeenCalledTimes(3);
    confirmation.resolve(fail({ kind: 'unreachable', message: 'The bridge briefly disconnected.' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onSignedIn).not.toHaveBeenCalled();
    expect(form.get()).toMatchObject({ key: '', status: signedOut });

    await vi.advanceTimersByTimeAsync(2000);
    expect(signin.status).toHaveBeenCalledTimes(4);
    superseded.resolve(ok({ ...signedOut, problem: 'An older sign-in result.' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(signin.status).toHaveBeenCalledTimes(4);
    expect(form.get().status).toEqual(signedOut);

    replacement.resolve(ok(signedIn));
    await vi.advanceTimersByTimeAsync(4000);
    expect(form.get().status).toEqual(signedIn);
    expect(onSignedIn).toHaveBeenCalledOnce();
    expect(signin.status).toHaveBeenCalledTimes(4);
    stop();
  });

  it('observes an accepted key on a scheduled poll when its immediate status read stalls', async () => {
    const signin = signInPort();
    const stalled = pendingSignInStatus();
    const onSignedIn = vi.fn();
    const form = new SignInConnection(signin, onSignedIn);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(0);
    signin.status.mockReturnValueOnce(stalled.promise).mockResolvedValue(ok(signedIn));
    form.setKey('alder-lane-stand-in');
    await form.useKey();
    expect(signin.status).toHaveBeenCalledTimes(2);
    expect(form.get()).toMatchObject({ key: '', busy: false, status: signedOut });

    await vi.advanceTimersByTimeAsync(2000);
    expect(form.get().status).toEqual(signedIn);
    expect(onSignedIn).toHaveBeenCalledOnce();
    stalled.resolve(ok(signedOut));
    await vi.advanceTimersByTimeAsync(4000);
    expect(signin.status).toHaveBeenCalledTimes(3);
    expect(form.get().status).toEqual(signedIn);
    expect(onSignedIn).toHaveBeenCalledOnce();
    stop();
  });
});

// #948: a first status read that fails, throws or stalls is read again, so first setup never stays blank.
describe('sign-in connection after a failed first status read', () => {
  const unreachable = () => fail({ kind: 'unreachable', message: 'The app’s backend could not be reached.' });
  const firstReads: [string, (signin: ReturnType<typeof signInPort>) => void][] = [
    ['fails', (signin) => signin.status.mockResolvedValueOnce(unreachable())],
    ['throws', (signin) => signin.status.mockRejectedValueOnce(new Error('The bridge briefly disconnected.'))],
    ['stalls', (signin) => signin.status.mockReturnValueOnce(pendingSignInStatus().promise)],
  ];

  it.each(firstReads)('shows the form once a later read succeeds when the first read %s', async (_, first) => {
    const signin = signInPort();
    first(signin);
    const form = new SignInConnection(signin, vi.fn());
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(form.get().status).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(signin.status).toHaveBeenCalledTimes(2);
    expect(form.get().status).toEqual(signedOut);
    stop();
  });

  it('keeps reading through repeated failures and hands off once signed in', async () => {
    const signin = signInPort();
    signin.status.mockResolvedValue(unreachable());
    const onSignedIn = vi.fn();
    const form = new SignInConnection(signin, onSignedIn);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signin.status).toHaveBeenCalledTimes(6);
    expect(form.get().status).toBeNull();
    signin.status.mockResolvedValue(ok(signedIn));
    await vi.advanceTimersByTimeAsync(2000);
    expect(onSignedIn).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signin.status).toHaveBeenCalledTimes(7);
    stop();
  });

  it('stops reading in Settings once the first read says signed in, as before', async () => {
    const signin = signInPort();
    signin.status.mockResolvedValue(ok(signedIn));
    const form = new SignInConnection(signin);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signin.status).toHaveBeenCalledOnce();
    expect(form.get().status).toEqual(signedIn);
    stop();
  });

  it('reads nothing more and ignores a late first reply once the form closes', async () => {
    const signin = signInPort();
    const first = pendingSignInStatus();
    signin.status.mockReturnValueOnce(first.promise);
    const form = new SignInConnection(signin, vi.fn());
    const stop = form.start();
    stop();
    first.resolve(ok(signedOut));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signin.status).toHaveBeenCalledOnce();
    expect(form.get().status).toBeNull();
  });
});

describe('shared-folder connection', () => {
  it('uses the only local match once and offers a retry when using it fails', async () => {
    const place = folderPort();
    place.get.mockResolvedValue(ok({ ...searching, found: [team] }));
    const message = 'The Punchlist folder could not be reached.';
    place.use.mockResolvedValueOnce(fail({ kind: 'unreachable', message }));
    const form = new SharedFolderConnection(place, true);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(15000);
    expect(place.use.mock.calls).toEqual([[team]]);
    expect(form.get()).toMatchObject({ busy: false, error: message });
    expect(sharedFolderOffer(form.get())).toMatchObject({ visible: true, offer: { path: team, inOneDrive: true } });
    await form.useFolder(team);
    expect(place.use.mock.calls).toEqual([[team], [team]]);
    expect(form.get()).toMatchObject({ busy: true, error: '' });
    stop();
  });

  it('waits for the person to choose when several matches exist and uses the confirmed folder', async () => {
    const place = folderPort();
    place.get.mockResolvedValue(ok({ ...searching, found: [team, otherTeam] }));
    const form = new SharedFolderConnection(place, true);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(place.use).not.toHaveBeenCalled();
    expect(sharedFolderOffer(form.get())).toMatchObject({ choices: [team, otherTeam], offer: { path: team } });
    form.choose(otherTeam);
    expect(place.use).not.toHaveBeenCalled();
    expect(sharedFolderOffer(form.get())).toMatchObject({ offer: { path: otherTeam } });
    await form.useFolder(otherTeam);
    expect(place.use.mock.calls).toEqual([[otherTeam]]);
    stop();
  });

  it('never stacks slow folder discovery calls or auto-uses a result after the connection closes', async () => {
    const place = folderPort();
    let finish!: (value: Result<SharedFolderStatus>) => void;
    const slowScan = new Promise<Result<SharedFolderStatus>>((resolve) => { finish = resolve; });
    place.get.mockReturnValueOnce(slowScan);
    const form = new SharedFolderConnection(place, true);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(15000);
    expect(place.get).toHaveBeenCalledOnce();
    finish(ok(searching));
    await vi.advanceTimersByTimeAsync(5000);
    expect(place.get).toHaveBeenCalledTimes(2);

    let finishLate!: (value: Result<SharedFolderStatus>) => void;
    place.get.mockReturnValueOnce(new Promise((resolve) => { finishLate = resolve; }));
    await vi.advanceTimersByTimeAsync(5000);
    stop();
    finishLate(ok({ ...searching, found: [team] }));
    await vi.advanceTimersByTimeAsync(10000);
    expect(place.get).toHaveBeenCalledTimes(3);
    expect(place.use).not.toHaveBeenCalled();
  });

  it('keeps the connected folder in Settings until a manually picked folder is confirmed', async () => {
    const place = folderPort();
    place.get.mockResolvedValue(ok({ ...searching, path: team }));
    place.pick.mockResolvedValue(ok({ path: manual, inOneDrive: false }));
    const form = new SharedFolderConnection(place);
    const stop = form.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(place.get).toHaveBeenCalledOnce();
    await form.pick();
    expect(form.get()).toMatchObject({ picked: { path: manual, inOneDrive: false }, status: { path: team } });
    expect(place.use).not.toHaveBeenCalled();
    form.cancel();
    expect(form.get()).toMatchObject({ picked: null, status: { path: team } });
    await form.pick();
    await form.useFolder(manual);
    expect(place.use.mock.calls).toEqual([[manual]]);
    stop();
  });
});

it('keeps polling sign-in status after a synchronous port failure', async () => {
  const signin = signInPort();
  signin.status.mockImplementationOnce(() => {
    throw new Error('Status unavailable');
  });
  const form = new SignInConnection(signin);
  const stop = form.start();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(form.get()).toMatchObject({ status: null, statusReadFailed: true });
    await vi.advanceTimersByTimeAsync(2000);
    expect(form.get().status).toEqual(signedOut);
  } finally {
    stop();
  }
});

it('retries refused Connect discovery over the install catalog on the five-second poll', async () => {
  const { startInstall } = await import('../../src/app/installCatalog');
  const place = folderPort();
  place.get.mockRejectedValueOnce(new Error('Discovery unavailable'))
    .mockResolvedValue(ok({ ...searching, found: [team] }));
  const startup = await startInstall({ place }, false, vi.fn());
  if (!startup.ok || startup.value.stage !== 'connect') throw new Error('Expected Connect');
  const stop = startup.value.form.start();
  try {
    await vi.advanceTimersByTimeAsync(4999);
    expect(place.use).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10001);
    expect(place.use).toHaveBeenCalledExactlyOnceWith(team);
  } finally {
    stop();
  }
});
