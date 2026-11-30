/**
 * A failure the file itself causes, which it will cause again (damaged, protected, not what its name says). Only a
 * refusal marks a Q&A log file damaged or a save rejected; any other failure (a timeout, LibreOffice not starting, a
 * file held for a moment) may pass and is tried again at the next update.
 */
export function refusal<E extends Error>(error: E): E & { refused: true } {
  return Object.assign(error, { refused: true as const });
}

export const isRefusal = (error: unknown): boolean => (error as { refused?: unknown } | null)?.refused === true;
