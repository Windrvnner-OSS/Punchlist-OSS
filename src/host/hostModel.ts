import { wrapService, type callLog } from '../backend/callLog';
import { StandInService, type ModelService } from '../backend/service';
import { currentStopSignal, signedInOrRenewing, type SignInToken, type TokenHolder } from '../backend/signInToken';
import type { Converter } from '../backend/convert';
import { modelService } from '../backend/model';

/** Set to true by the `punchlist` program's build only (scripts/cli-build.mjs); tests and other builds leave it out. */
declare const __REAL_MODEL__: boolean | undefined;
export const realBuild = () => typeof __REAL_MODEL__ !== 'undefined' && __REAL_MODEL__;

/** The test stand-in responses, but model calls still need the shared sign-in (#1739). */
export function hostModel(holder: SignInToken) {
  const service = new StandInService(() => '', '');
  const complete = service.complete.bind(service);
  service.complete = async (...args) => {
    await holder.get();
    return complete(...args);
  };
  const converse = service.converse.bind(service);
  service.converse = async (input, report) => {
    await holder.get();
    return converse(input, report);
  };
  return service;
}

/** The key check beside the stand-in: it takes any key the person types, as the stand-in answers any request. */
function standInProbe(token: SignInToken) {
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
export function hostService(
  holder: SignInToken, convert?: Converter, real = realBuild(), log?: ReturnType<typeof callLog>,
): ModelService {
  return real ? modelService({ token: holder, convert, log }).service : wrapService(hostModel(holder), undefined, log);
}

/**
 * The session load lists models outside any command, so it enters as a request of its own: with a saved sign-in being
 * renewed it waits for the renewal instead of failing as signed out (#1739).
 */
function listingInRequest(holder: TokenHolder, service: ModelService): ModelService {
  const never = new AbortController().signal;
  // a listing a command asks for stops with that command; the session load, outside any command, never stops
  const signal = () => currentStopSignal() ?? never;
  const wrapped = Object.create(service) as ModelService;
  wrapped.models = () => holder.withRequest(signal(), () => service.models());
  wrapped.whoami = () => holder.withRequest(signal(), () => service.whoami());
  return wrapped;
}

/**
 * What the host's backend takes from the model side, the service and who is signed in. With
 * nobody signed in the app opens read-only with no models instead of asking the service for them with no key, and
 * loads them again once someone signs in. Activity reads distinguish calls waiting for a replacement credential.
 * `service` is a seam for tests.
 */
export function hostModelOptions(holder: TokenHolder, convert?: Converter, service = hostService(holder, convert)) {
  return {
    service: listingInRequest(holder, service),
    // a saved sign-in being renewed is signed in: the session load waits for the renewal like any request
    signedInNow: () => signedInOrRenewing(holder),
    signedOut: () => holder.waiting(),
  };
}
