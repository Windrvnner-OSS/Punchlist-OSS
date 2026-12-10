import { chained } from '../domain/errors';
import { errorText, fail } from '../domain/result';
import type { CheckDelivery, SaveDelivery } from '../ports';
import { noted } from '../ports/errorNotes';
import { PunchlistFolderFault } from './punchlistFolderFault';
import type { SharedFirstStream } from './sharedFirstStream';

import { currentStopSignal } from './signInToken';
import { sleepUnlessStopped } from './sleep';
import { stopCut } from './stopCut';

export async function waitForSavePoll(ms: number, host?: AbortSignal) {
  const command = currentStopSignal();
  const stop = host && command && host !== command ? AbortSignal.any([host, command]) : host ?? command;
  await sleepUnlessStopped(ms, true, stop);
  if (stop?.aborted) throw stopCut(undefined, stop.reason);
}

export class SaveNotConfirmed extends Error {
  constructor(readonly saveId: string, readonly target: string, cause: unknown) {
    super(`Checking delivery (${target})`, { cause });
    this.name = 'SaveNotConfirmed';
  }
}

export function checkingDelivery(error: SaveNotConfirmed) {
  return fail<never>({
    kind: 'rejected', reason: 'saveNotConfirmed', saveId: error.saveId,
    message: 'Checking delivery. Draft kept on this PC.', cause: errorText(error),
  });
}

export function folderSave<T>(save: () => T): T {
  try {
    return save();
  } catch (error) {
    throw new PunchlistFolderFault(errorText(error), { cause: error });
  }
}

export function refusedSave(label: 'Check' | 'Document', target: string, error: unknown): never {
  return folderSave(() => { throw chained(`${label} save refused (${target})`, error); });
}

export interface EffectEvidence {
  id: string;
  effect: string;
  cause: unknown;
}

export function projectionFailure(id: string, cause: unknown): EffectEvidence {
  noted(cause, `Projecting committed save ${id}`);
  return { id, effect: 'projection', cause };
}

type View = Pick<ReturnType<SharedFirstStream['refresh']>, 'drafts' | 'held' | 'incomplete'>;
type Outcome = ReturnType<SharedFirstStream['save']>;

export function deliveryOf(
  view: View, stream?: 'journal', effects: readonly EffectEvidence[] = [],
): CheckDelivery {
  const saves: CheckDelivery['saves'] = view.drafts.map((draft) => ({
    id: draft.sealed.saveId, stream, state: draft.status === 'refused' ? 'refused' : 'checking', cause: draft.cause,
  }));
  for (const { sealed, error } of view.held) {
    if (!saves.some(({ id }) => id === sealed.saveId)) {
      saves.push({ id: sealed.saveId, stream, state: 'held', cause: errorText(error) });
    }
  }
  for (const { id, effect, cause } of effects) {
    saves.push({ id, stream, effect, state: 'held', cause: cause === undefined ? undefined : errorText(cause) });
  }
  return { incomplete: view.incomplete || saves.length > 0, saves };
}

export function saveDelivery(
  { status, save }: Outcome, stream?: 'journal', effects?: readonly EffectEvidence[],
): SaveDelivery {
  const drafts = status === 'committed' ? [] : [save];
  return { status, delivery: deliveryOf({ drafts, held: [], incomplete: false }, stream, effects) };
}
