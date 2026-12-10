import { noted } from './errorNotes';

/** Note the other failures in the fan-in. Stop cuts are skipped by `noted`. */
export function noteSecondary(errors: readonly unknown[], what: string): void {
  for (const error of errors) noted(error, what);
}
