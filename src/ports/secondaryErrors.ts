import { noted } from './errorNotes';

/** Keep the failures that did not become the fan-in's primary error. */
export function noteSecondary(errors: readonly unknown[], what: string): void {
  for (const error of errors) noted(error, what);
}
