/** Why a draft shows as failed when the request that asked for it ended before its answer was kept. */
export const DRAFT_ENDED = 'The session that asked for this draft ended before the answer came back';

/** The reason a draft shows when its request ended: the latest refusal of its kept reply wins over an earlier error. */
export function endedError(error: string | undefined, refusal: string | undefined): string {
  return refusal ? `The draft could not be saved: ${refusal}` : error ?? DRAFT_ENDED;
}
