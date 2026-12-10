export { setImmediate as nextTurn } from 'node:timers/promises';

// A scheduling unit, not a read limit (#444).
export const CSV_TEXT_SLICE = 256 * 1024;
