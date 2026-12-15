import { z } from 'zod';

// Older operations and callers can write deal records without asking this PC to index a folder.
const IndexHere = z.literal(true).optional().describe('True when this PC indexes the folders now');

/** The off switch of the lookup and the first check that follow indexing: `--auto-run=false` (#1739). */
export const AutoRunInput = z.boolean().optional()
  .describe('Look up and check by itself when indexing ends. Pass --auto-run=false to skip.');

/** What a command that indexes folders takes besides its own input */
export const indexOptions = { indexHere: IndexHere, autoRun: AutoRunInput };
