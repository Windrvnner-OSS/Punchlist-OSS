import { StandInService } from '../backend/service';
import type { SignInToken } from '../backend/signInToken';

/** The test host keeps its stand-in responses, but requires the shared sign-in for model calls (#1739). */
export function hostModel(holder: SignInToken) {
  const service = new StandInService(() => '', '');
  const complete = service.complete.bind(service);
  service.complete = async (input) => {
    await holder.get();
    return complete(input);
  };
  const converse = service.converse.bind(service);
  service.converse = async (input) => {
    await holder.get();
    return converse(input);
  };
  return service;
}
