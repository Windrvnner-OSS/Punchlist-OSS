import type { CheckDelivery } from '../ports';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { PunchlistFolderFault } from './punchlistFolderFault';
import { parseCheckLine, roundsEndedBy } from './rounds';
import { sealedPayload } from './sealedSave';
import { deliveryOf, requireCommitted } from './streamDelivery';
import { SharedFirstStream } from './sharedFirstStream';
import type { SealedSave } from './sealedSave';
import type { ConversationFolders } from './conversationDelivery';

type CheckRow = NonNullable<ReturnType<typeof parseCheckLine>>;

export class CheckStreams<Row extends CheckRow> {
  private readonly held = new Map<string, Row[]>(); // No team folder: results live only for this session.
  private readonly shared = new Map<string, SharedFirstStream>();
  private readonly savedRows = new Map<string, Row[]>();
  private readonly savedDelivery = new Map<string, CheckDelivery>();
  private readonly ended = new Map<string, Set<string>>();
  private readonly parsed = new WeakMap<object, Row | undefined>();

  constructor(
    private readonly folders: ConversationFolders | undefined,
    private readonly pc: string,
    private readonly clock: () => string,
    private readonly effects: (
      dealId: string, row: Row, save?: SealedSave, stream?: SharedFirstStream,
    ) => CheckDelivery['saves'],
  ) {}

  private stream(dealId: string) {
    const { folders } = this;
    if (!folders) return undefined;
    let log = this.shared.get(dealId);
    if (!log) {
      log = new SharedFirstStream('check', dealId, folders, ({ sealed }) =>
        !!folders.install?.owns() && this.parse(sealed)?.pc === folders.install.id);
      this.shared.set(dealId, log);
    }
    return log;
  }

  private parse(save: SealedSave) {
    if (!this.parsed.has(save)) {
      this.parsed.set(save, parseCheckLine(sealedPayload(save).toString('utf8')) as Row | undefined);
    }
    return this.parsed.get(save);
  }

  lines(dealId: string): Row[] {
    const log = this.stream(dealId);
    if (!log) return (this.held.get(dealId) ?? []).slice();
    const view = log.refresh();
    const delivery = deliveryOf(view);
    for (const { name, error } of view.readEvidence) {
      // Do not pass a completely unavailable cold listing off as an empty check history.
      if (!name && !view.records.length) {
        // The checklist read already supplies context. Keep the original listing diagnostic once.
        const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
        throw new PunchlistFolderFault(errorText(cause), { cause });
      }
      noted(error, `Reading check save ${name}`);
    }
    const rows = view.records.flatMap((save) => {
      const row = this.parse(save);
      if (row) {
        this.noteEnd(dealId, row);
        delivery.saves.push(...this.effects(dealId, row, save, log));
      }
      return row ? [row] : [];
    });
    delivery.incomplete ||= delivery.saves.length > 0;
    this.savedDelivery.set(dealId, delivery);
    this.savedRows.set(dealId, rows);
    return rows;
  }

  private noteEnd(dealId: string, row: Row) {
    const ids = roundsEndedBy(row);
    if (!ids.length) return;
    const ended = this.ended.get(dealId) ?? new Set<string>();
    for (const id of ids) ended.add(id);
    this.ended.set(dealId, ended);
  }

  roundEnded(dealId: string, roundId: string) {
    const log = this.stream(dealId);
    if (log) this.readRoundEnds(dealId, log);
    return this.ended.get(dealId)?.has(roundId) ?? false;
  }

  private readRoundEnds(dealId: string, log: SharedFirstStream) {
    if (!this.savedRows.has(dealId)) {
      this.lines(dealId);
      return;
    }
    const { records, evidence } = log.discover();
    for (const { name, error } of evidence) {
      if (!name) throw new PunchlistFolderFault(errorText(error), { cause: error });
      noted(error, `Reading check save ${name}`);
    }
    for (const save of records) {
      const row = this.parse(save);
      if (row) this.noteEnd(dealId, row);
    }
  }

  say(dealId: string, line: Omit<Row, 'v' | 'at' | 'n'>) {
    const at = this.clock();
    const row = (n: number) => ({ v: 1, at, n, pc: this.pc, ...line }) as unknown as Row;
    const log = this.stream(dealId);
    if (!log) {
      const rows = this.held.get(dealId) ?? [];
      rows.push(row(rows.length + 1));
      this.held.set(dealId, rows);
      this.noteEnd(dealId, rows[rows.length - 1]);
      this.effects(dealId, rows[rows.length - 1]);
      return { at, n: rows.length };
    }
    try {
      const outcome = log.save((order) => Buffer.from(JSON.stringify(row(order))));
      const save = requireCommitted(outcome, 'Check');
      const n = save.events[0].order;
      const committed = row(n);
      this.noteEnd(dealId, committed);
      this.effects(dealId, committed, save, log);
      return { at, n };
    } catch (error) {
      throw new PunchlistFolderFault(errorText(error), { cause: error });
    }
  }

  retry(dealId: string, saveId: string) {
    const log = this.stream(dealId);
    if (!log) throw new Error('There is no shared check stream for this deal');
    const outcome = log.retry(saveId);
    const save = requireCommitted(outcome, 'Check');
    const row = this.parse(save);
    if (row) {
      this.noteEnd(dealId, row);
      this.effects(dealId, row, save, log);
    }
  }

  cached(dealId: string) {
    return this.savedRows.get(dealId);
  }

  delivery(dealId: string) {
    return this.savedDelivery.get(dealId);
  }
}
