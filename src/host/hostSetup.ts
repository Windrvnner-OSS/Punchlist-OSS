import { SignIn } from '../app/actions/signIn';
import { TeamFolder } from '../app/actions/teamFolder';
import { describeCatalog } from '../app/catalog';
import type { Store } from '../app/store';
import { parseCatalogInput, runHostedAction, type ActionOutcome, type CatalogRequest } from '../app/dispatchCatalog';
import { fail, invalid, notFound, rejected, unavailable, type Result } from '../domain/result';
import type { AiSignIn, SharedPlace } from '../ports';
import { sessionReply, type Request } from './catalogPeer';

const noFolder = () => unavailable('No Punchlist folder is set. Run `punchlist team --folder <path>`.');

/**
 * #1739: Serve an outside client while the host is in folder setup. Only sign-in and the Punchlist
 * folder work; the actions' own checks and safe errors apply, and everything else says to set the folder first.
 */
export function hostSetup({ place, signin }: { place: SharedPlace; signin: AiSignIn }) {
  // Both actions read only `services` (and SignIn waits for a session, of which there is none yet); the folder
  // switch finds no runtime for a store it does not know.
  const setupStore = { services: { place, signin }, settleSignIn: async () => null } as unknown as Store;
  const actions = { SignIn, TeamFolder } as const;
  // One folder choice at a time, so a reply never reports another client's folder.
  let choosing = false;

  const session = {
    describe: () => describeCatalog(),
    confirm: async () => fail(notFound('Confirmation is no longer available')),
    async dispatch(
      request: CatalogRequest, _take?: unknown, connection?: AbortSignal,
    ): Promise<Result<ActionOutcome>> {
      const { name, base, fileGrant } = request;
      if (name !== 'SignIn' && name !== 'TeamFolder') return noFolder();
      // neither entry reads a record revision or a file, so the catalog's own refusal of either applies here too
      if (base !== undefined || fileGrant !== undefined) return fail(invalid(`${name} takes no revision or file`));
      const run = (signal?: AbortSignal) => {
        const entry = actions[name];
        const parsed = parseCatalogInput(setupStore, entry, request, undefined);
        return parsed.ok ? runHostedAction(setupStore, entry, parsed.value, signal) : parsed;
      };
      if (name === 'SignIn') return run(connection);
      if (choosing) return fail(rejected('The Punchlist folder is being set.'));
      choosing = true;
      try {
        return await run();
      } finally {
        choosing = false;
      }
    },
  };

  async function reply({ method, payload, bytes }: Request, connection?: AbortSignal): Promise<Result<unknown>> {
    // nothing here reads a file, so a staged one is answered like any other entry: set the folder first
    if (bytes !== undefined) return noFolder();
    return sessionReply(session, method, payload, connection);
  }
  // While a folder is being chosen here, other requests stay on this route, so none sees a half-made choice.
  return Object.assign(reply, { busy: () => choosing });
}
