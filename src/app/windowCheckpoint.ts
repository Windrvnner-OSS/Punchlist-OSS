import { flushKeptImports } from './keptImports';

/** Capture fields before attempting imports, including when field capture fails. */
export function checkpointWindowDrafts(flushFields: () => boolean) {
  let fields = false;
  try {
    fields = flushFields() === true;
  } catch {
    // A failed field capture must still give imports their own write attempt.
  }
  try {
    return { fields, imports: flushKeptImports() };
  } catch {
    return { fields, imports: false };
  }
}

/** Both local writes must acknowledge before the desktop changes folders or exits. */
export function checkpointWindow(flushFields: () => boolean): boolean {
  const saved = checkpointWindowDrafts(flushFields);
  return saved.fields && saved.imports === true;
}
