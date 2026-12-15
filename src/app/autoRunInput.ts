import { z } from 'zod';

/** The off switch of the lookup and the first check that follow indexing: `--auto-run=false` (#1739). */
export const AutoRunInput = z.boolean().optional()
  .describe('Look up and check by itself when indexing ends. Pass --auto-run=false to skip.');
