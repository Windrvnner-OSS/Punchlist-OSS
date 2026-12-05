import { z } from 'zod';
import { SignIn } from '../app/actions/signIn';
import { TeamFolder } from '../app/actions/teamFolder';
import { describeCatalog } from '../app/catalog';
import type { Store } from '../app/store';
import { fail, notFound, ok, unavailable, type Result } from '../domain/result';
import type { AiSignIn, SharedPlace } from '../ports';
import type { catalogMethods } from './socketFrames';

const dispatchPayload = z.strictObject({ name: z.string().min(1), input: z.json() });

const noFolder = () => unavailable('No Punchlist folder is set. Run `punchlist team --folder <path>`.');

/**
 * #1739: Serve an outside client while the host has no runtime yet (a fresh install). Only sign-in and the Punchlist
 * folder work; the actions' own checks and safe errors apply, and everything else says to set the folder first.
 */
export function hostSetup({ place, signin }: { place: SharedPlace; signin: AiSignIn }) {
  // Both actions read only `services`; the folder switch finds no runtime for a store it does not know.
  const setupStore = { services: { place, signin } } as unknown as Store;
  const actions = { SignIn, TeamFolder } as const;

  return async function reply(
    request: { method: typeof catalogMethods[number]; payload: unknown },
  ): Promise<Result<unknown>> {
    if (request.method === 'catalog.describe') return ok(describeCatalog('outside'));
    if (request.method === 'catalog.confirm') return fail(notFound('Confirmation is no longer available'));
    const parsed = dispatchPayload.safeParse(request.payload);
    if (!parsed.success) return fail({ kind: 'invalid', message: 'Invalid catalog request' });
    const { name, input } = parsed.data;
    if (name !== 'SignIn' && name !== 'TeamFolder') return noFolder();
    const result = await actions[name].run(setupStore, input as never, 'hosted');
    return result.ok ? ok({ kind: 'action', data: result.value }) : result;
  };
}
