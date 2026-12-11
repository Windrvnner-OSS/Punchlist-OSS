import { z } from 'zod';
import { QaLog, UnreadLogRow } from '../../domain/model';
import { fail, notFound, ok } from '../../domain/result';
import { dealMissing, defineAction } from '../action';
import { logOf, qaLogStatus, sameLogLink, type QaLogStatusData } from '../qaLog';
import { readLinkedLog } from '../qaLogFile';
import type { Store } from '../store';

const last = QaLog.shape.last.unwrap().shape;
const logStatusOutput = z.object({
  file: z.string(),
  folder: z.string(),
  sheet: z.string(),
  last: z.object({ at: last.at, by: last.by, archive: last.archive,
    wrote: last.wrote.unwrap(), displaced: last.displaced.unwrap() }).nullable(),
  state: z.enum(['idle', 'updating', 'waiting', 'failed']),
  waitingBy: z.string().optional(),
  undo: z.object({ command: z.literal('undo'), handle: z.string(), count: z.number().int().positive() }).optional(),
  unreadCount: z.number().int().nonnegative(),
  unread: z.array(UnreadLogRow),
  needsPlacing: z.array(z.object({
    file: z.string(), hash: z.string(), n: z.number().int().positive(), text: z.string(),
    rows: z.array(z.object({ row: z.number().int().positive(), text: z.string() })),
  })),
});

const noWrites = { added: 0, answered: 0, updated: 0, changed: 0 };

export const QaLogStatus = defineAction({
  name: 'QaLogStatus',
  description: 'Show the linked Q&A log, its last update, unread rows and edits to place. For example, log.',
  confirms: false,
  output: logStatusOutput,
  input: z.object({ deal: z.string().min(1).describe('The deal whose Q&A log to show') }),
  async run(store, { deal }) {
    const missing = dealMissing(store, deal);
    if (missing) return missing;
    const log = logOf(store, deal);
    if (!log) return fail(notFound('This deal has no Q&A log yet', deal));
    const read = await pendingEdits(store, deal, log);
    if (!sameLogLink(logOf(store, deal), log)) {
      return fail(notFound(`The linked Q&A log changed (${log.name}). Run log again`, deal));
    }
    const { running, outcome, undo } = qaLogStatus(store, deal);
    const { file, folder, sheet } = log;
    const last = logOf(store, deal)?.last;
    const unread = last?.unread ?? [];
    return ok({
      file, folder, sheet, last: lastUpdate(last), unreadCount: unread.length, unread,
      state: logState(running, outcome, read.ok),
      ...(outcome?.kind === 'retrying' && outcome.by ? { waitingBy: outcome.by } : {}),
      ...(undo ? { undo } : {}),
      needsPlacing: read.ok ? read.value : [],
    });
  },
});

function lastUpdate(last: QaLog['last']) {
  if (!last) return null;
  const { at, by, archive, wrote, displaced } = last;
  return { at, by, archive, wrote: wrote ?? { ...noWrites, changed: Object.keys(last.changed).length },
    displaced: displaced ?? 0 };
}

function logState(running: boolean, outcome: QaLogStatusData | undefined, read: boolean) {
  if (running) return 'updating';
  if (outcome?.kind === 'retrying') return 'waiting';
  if (!read || outcome?.kind === 'failed' || outcome?.kind === 'retryLimit') return 'failed';
  return 'idle';
}

async function pendingEdits(store: Store, dealId: string, log: QaLog) {
  const files = store.services.qaLogs;
  if (!files || qaLogStatus(store, dealId).running) return ok([]);
  const read = await readLinkedLog(files, log, true);
  if (!read.ok) return read;
  const { kept } = read.value.table;
  const hashes = new Map(kept?.files.map(({ name, hash }) => [name, hash]));
  return ok((kept?.ask ?? []).map(({ file, question, rows, cells }, index) => ({
    file, hash: hashes.get(file)!, n: index + 1, text: question,
    rows: rows.map(({ line }, index) => ({
      row: line, text: cells.map(({ heading, rows }) => `${heading}: ${rows[index]}`).join('\n') || question,
    })),
  })));
}
