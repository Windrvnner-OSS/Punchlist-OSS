import { z } from 'zod';

/** Dismiss a notice by the number `status` shows, which also clears a kept copy saved on this PC (#1739). */
export const DismissNotice = {
  name: 'DismissNotice',
  kind: 'action',
  description: 'Dismiss a notice shown by status',
  confirms: false,
  input: z.strictObject({ noticeId: z.number().int().positive().describe('The notice number status shows') }),
} as const;

/** Run the action a notice offers (its retry or reload), once, by the intent id `status` shows (#1739). */
export const RunNotice = {
  name: 'RunNotice',
  kind: 'action',
  description: "Run a notice's action, such as Retry now, by the intent id status shows",
  confirms: false,
  input: z.strictObject({ intentId: z.uuid().describe("The notice action's intent id from status") }),
} as const;
