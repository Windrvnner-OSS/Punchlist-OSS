import { SignIn } from '../app/actions/signIn';
import { TeamFolder } from '../app/actions/teamFolder';
import { describeCatalog } from '../app/catalog';
import type { Store } from '../app/store';
import type { ActionOutcome } from '../app/dispatchCatalog';
import { fail, invalid, notFound, ok, rejected, unavailable, type Result } from '../domain/result';
import type { AiSignIn, SharedPlace } from '../ports';
import { sessionReply, type Request } from './catalogPeer';

const noFolder = () => unavailable('No Punchlist folder is set. Run `punchlist team --folder <path>`.');

/**
 * #1739: Serve an outside client while the host has no runtime yet (a fresh install). Only sign-in and the Punchlist
 * folder work; the actions' own checks and safe errors apply, and everything else says to set the folder first.
 */
export function hostSetup({ place, signin }: { place: SharedPlace; signin: AiSignIn }) {
  // Both actions read only `services`; the folder switch finds no runtime for a store it does not know.
  const setupStore = { services: { place, signin } } as unknown as Store;
  const actions = { SignIn, TeamFolder } as const;
  // One folder choice at a time, so a reply never reports another client's folder.
  let choosing = false;

  const session = {
    describe: () => describeCatalog('outside'),
    confirm: async () => fail(notFound('Confirmation is no longer available')),
    async dispatch({ name, input }: { name: string; input: unknown }): Promise<Result<ActionOutcome>> {
      if (name !== 'SignIn' && name !== 'TeamFolder') return noFolder();
      if (choosing && name === 'TeamFolder') return fail(rejected('The Punchlist folder is being set.'));
      choosing = name === 'TeamFolder';
      try {
        const result = await actions[name].run(setupStore, input as never, 'hosted');
        return result.ok ? ok({ kind: 'action', data: result.value }) : result;
      } finally {
        if (name === 'TeamFolder') choosing = false;
      }
    },
  };

  async function reply({ method, payload, bytes }: Request): Promise<Result<unknown>> {
    if (bytes !== undefined) return fail(invalid('Catalog requests do not carry file contents'));
    return sessionReply(session, method, payload);
  }
  // While a folder is being chosen here, other requests stay on this route, so none sees a half-made choice.
  return Object.assign(reply, { busy: () => choosing });
}
