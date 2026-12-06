import { StandInService, type ModelService } from '../backend/service';
import type { SignInToken, TokenHolder } from '../backend/signInToken';
import type { Converter } from '../backend/convert';
import { modelService } from '../desktop/model';

/** Set to true by the `punchlist` program's build only (scripts/cli-build.mjs); tests and other builds leave it out. */
declare const __REAL_MODEL__: boolean | undefined;
const realBuild = () => typeof __REAL_MODEL__ !== 'undefined' && __REAL_MODEL__;

/** A test build stands in for a PC under a fixed name and user; the shipped build is this PC and its user. */
export const hostIdentity = () => (realBuild() ? {} : { label: 'Test host', user: () => 'Test user' });

/** The test stand-in responses, but model calls still need the shared sign-in (#1739). */
export function hostModel(holder: SignInToken) {
  const service = new StandInService(() => '', '');
  const complete = service.complete.bind(service);
  service.complete = async (input, report) => {
    await holder.get();
    return complete(input, report);
  };
  const converse = service.converse.bind(service);
  service.converse = async (input, report) => {
    await holder.get();
    return converse(input, report);
  };
  return service;
}

/** The key check beside the stand-in: it takes any key the person types, as the stand-in answers any request. */
export function standInProbe(token: SignInToken) {
  return { async checkSignIn() { await token.get(); } };
}

/** The key check the host runs on a pasted key: the configured service's in the shipped program, else the stand-in's */
export function hostKeyProbe(token: SignInToken, real = realBuild()) {
  return real ? modelService({ token }).service : standInProbe(token);
}

/**
 * Decision (#1739): the shipped program talks to the configured model service with the shared sign-in; every other
 * build keeps the stand-in for tests.
 */
export function hostService(holder: SignInToken, convert?: Converter, real = realBuild()): ModelService {
  return real ? modelService({ token: holder, convert }).service : hostModel(holder);
}

/**
 * What the host's backend takes from the model side, as the desktop passes it: the service and who is signed in. With
 * nobody signed in the app opens read-only with no models instead of asking the service for them with no key, and
 * loads them again once someone signs in. The host never shows a sign-in prompt itself, so waiting for a key is
 * always "signed out" here. `service` is a seam for tests.
 */
export function hostModelOptions(holder: TokenHolder, convert?: Converter, service = hostService(holder, convert)) {
  return {
    service,
    signedInNow: () => holder.signedIn(),
    signingIn: () => false,
    signedOut: () => holder.waiting(),
  };
}
