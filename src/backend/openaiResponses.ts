/**
 * Stored responses expire. The HTTP refusal of a turn that carries on from a missing response is not specified in the
 * Responses reference, so it is not matched: a refused turn asks Retrieve a response, and its 404 says it is gone.
 */
import { noted } from '../ports/errorNotes';
import { redactedCause } from './requestDiagnostics';

/** 400 and 404 are the refusals a turn that carries on from a missing response can come back with */
export const refusedTurn = (error: unknown) =>
  [400, 404].includes((error as { status?: number } | null)?.status ?? 0);

/**
 * Whether the server has no response with this id. `retrieve` is one Retrieve a response call and fails with its
 * status. A failure is noted with the provider and the model of the turn that asked, and only a 404 says it is gone.
 */
export async function responseMissing(
  retrieve: (id: string) => Promise<unknown>, id: string, identity: { provider: string; model: string },
): Promise<boolean> {
  try {
    await retrieve(id);
    return false;
  } catch (error) {
    noted(redactedCause(error, [], identity), 'checking whether a stored response is gone');
    return (error as { status?: number } | null)?.status === 404;
  }
}
