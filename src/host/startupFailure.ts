import { causeOf } from '../backend/aiFailure';

/** What the host tells its caller when it cannot start: the code, and the error with all of its causes. */
export function startupFailure(error: unknown) {
  return { code: (error as NodeJS.ErrnoException | null)?.code, message: causeOf(error) };
}
