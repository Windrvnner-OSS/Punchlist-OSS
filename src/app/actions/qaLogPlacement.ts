import { z } from 'zod';
import { QaLog } from '../../domain/model';
import { fail, invalid, notFound, ok, rejected } from '../../domain/result';
import { dealMissing, defineAction } from '../action';
import { logOf, updateQaLog } from '../qaLog';
import { LEAVE_KEPT_OUT, NEW_KEPT_ROW, validKeptPlacement, type PlaceKept } from '../qaLogFile';

const choice = z.object({
  file: z.string().min(1).describe('The retained file shown by log'),
  hash: z.string().min(1).describe('The retained file hash shown by log'),
  row: z.union([z.number().int().positive(), z.literal('new'), z.literal('leave')])
    .describe('The offered worksheet row, new for a new row, or leave to keep the edit in the archive'),
});
type Choice = z.infer<typeof choice>;

const counts = QaLog.shape.last.unwrap().shape.wrote.unwrap().extend({ unmerged: z.number().int() });
const placementOutcome = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('updated'), path: z.string(), counts, clashed: z.number().int() }),
  z.object({
    kind: z.literal('retrying'), by: z.string().optional(), reason: z.enum(['busy', 'conflict']),
  }),
  z.object({ kind: z.literal('retryLimit'), minutes: z.number().int() }),
  z.object({
    kind: z.literal('canceled'), unmerged: z.number().int().optional(), logChanged: z.literal(true).optional(),
  }),
]);

export const PlaceKeptEdit = defineAction({
  name: 'PlaceKeptEdit',
  description: 'Place retained log edits. For example, place edits with the file, hash and row shown by log.',
  confirms: false,
  output: placementOutcome,
  input: z.object({
    dealId: z.string().min(1).describe('The deal whose retained log edits to place'),
    choices: z.array(choice).min(1).describe('One placement per pending edit, in log order within each file'),
  }),
  async run(store, { dealId, choices }) {
    const missing = dealMissing(store, dealId);
    if (missing) return missing;
    if (!logOf(store, dealId)) return fail(notFound('This deal has no Q&A log yet', dealId));
    const outcome = await updateQaLog(store, dealId, { place: placement(choices) });
    if (outcome.kind === 'failed') return fail(outcome.error);
    if (outcome.kind === 'busy') {
      return fail(rejected('Q&A log is being updated', dealId));
    }
    return ok(outcome);
  },
});

function placement(choices: Choice[]): PlaceKept {
  return async (asks, files) => {
    if (choices.length !== asks.length) {
      return fail(invalid('Each kept edit needs its own log row or placement'));
    }
    const hashes = new Map(files.map(({ name, hash }) => [name, hash]));
    const byFile = new Map<string, Choice[]>();
    for (const choice of choices) {
      const prior = byFile.get(choice.file);
      if (prior) prior.push(choice);
      else byFile.set(choice.file, [choice]);
    }
    const rows: number[] = [];
    for (const ask of asks) {
      const choice = byFile.get(ask.file)?.shift();
      if (!choice || hashes.get(ask.file) !== choice.hash) {
        return fail(rejected('The retained log edits changed. Run log again'));
      }
      rows.push(placementIndex(ask.rows, choice.row));
    }
    return validKeptPlacement(asks, rows)
      ? ok(rows) : fail(invalid('Each kept edit needs its own log row or placement'));
  };
}

function placementIndex(rows: { line: number }[], row: Choice['row']): number {
  if (row === 'new') return NEW_KEPT_ROW;
  if (row === 'leave') return LEAVE_KEPT_OUT;
  const index = rows.findIndex(({ line }) => line === row);
  // A missing worksheet row is not the sentinel for a new row.
  return index < 0 ? Number.NaN : index;
}
