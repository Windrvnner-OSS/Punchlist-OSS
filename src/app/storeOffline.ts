import { failureText } from '../domain/result';
import type { AiSignIn, Services, SessionValue } from '../ports';
import { noted } from '../ports/errorNotes';
import { readSignInRevision } from './actions/signIn';
import type { State } from './state';
import { withModelFailure } from './storeBoot';

/** What the offline session's reload needs from the Store. */
export interface OfflineHost {
  get(): State;
  set(state: State): void;
  cancelProbe(): void;
  applySession(value: SessionValue, net: State['net']): void;
  netUp(): void;
}

/** Decision: a saved sign-in is already loaded when the host opens offline. Its revision, or undefined. */
export async function offlineRevision(signin: AiSignIn | undefined): Promise<number | undefined> {
  if (!signin) return undefined;
  const result = await readSignInRevision(signin);
  if (!result.ok) {
    noted(failureText(result.error), 'reading the offline sign-in revision');
    return undefined;
  }
  return result.value.signedIn ? result.value.revision : undefined;
}

/** What the connection probe's session load means for an app that opened offline (#1739). */
export function applyOfflineResult(
  host: OfflineHost, result: Awaited<ReturnType<Services['session']['load']>>,
): boolean {
  const state = host.get();
  if (!result.ok) {
    host.set({ ...state, net: withModelFailure(state.net, result.error) });
    return false;
  }
  const { modelWhy: _why, modelCause: _cause, ...net } = state.net;
  if (!result.value.models.length) {
    host.cancelProbe();
    host.set({ ...state, net: { ...net, down: false } });
    return false;
  }
  host.applySession(result.value, net);
  host.netUp();
  return true;
}
