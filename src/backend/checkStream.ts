import type { CheckDelivery } from '../ports';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { PunchlistFolderFault } from './punchlistFolderFault';
import { parseCheckLine, roundsEndedBy } from './rounds';
import { sealedPayload } from './sealedSave';
import { deliveryOf, folderSave, projectionFailure, refusedSave, saveDelivery } from './streamDelivery';
import type { EffectEvidence } from './streamDelivery';
import { SharedFirstStream } from './sharedFirstStream';
import type { SealedSave } from './sealedSave';
import type { ConversationFolders } from './conversationDelivery';

type PendingWrite = { status: 'pending'; id: string; target: string; cause: unknown };
type CheckedWrite = { status: 'committed'; at: string; n: number } | PendingWrite;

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
    ) => EffectEvidence[],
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
    const effects: EffectEvidence[] = [];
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
        effects.push(...this.runEffects(dealId, row, save, log));
      }
      return row ? [row] : [];
    });
    this.savedDelivery.set(dealId, deliveryOf(view, undefined, effects));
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

  say(dealId: string, line: Omit<Row, 'v' | 'at' | 'n'>): CheckedWrite {
    const at = this.clock();
    const row = (n: number) => ({ v: 1, at, n, pc: this.pc, ...line }) as unknown as Row;
    const log = this.stream(dealId);
    if (!log) {
      const rows = this.held.get(dealId) ?? [];
      rows.push(row(rows.length + 1));
      this.held.set(dealId, rows);
      this.noteEnd(dealId, rows[rows.length - 1]);
      this.runEffects(dealId, rows[rows.length - 1]);
      return { status: 'committed', at, n: rows.length };
    }
    const outcome = folderSave(() => log.save((order) => Buffer.from(JSON.stringify(row(order)))));
    const { save, status, error } = outcome;
    if (status === 'refused') refusedSave('Check', save.target, error);
    if (status === 'pending') return { status, id: save.sealed.saveId, target: save.target, cause: error };
    const n = save.sealed.events[0].order;
    const committed = row(n);
    this.noteEnd(dealId, committed);
    const delivery = saveDelivery(outcome, undefined, this.runEffects(dealId, committed, save.sealed, log));
    if (delivery.delivery.incomplete) this.keepDelivery(dealId, save.sealed.saveId, delivery.delivery);
    return { status, at, n };
  }

  pollSave(dealId: string, pending: PendingWrite): CheckedWrite {
    const { id } = pending;
    const log = this.stream(dealId)!;
    const { view, save, draft } = log.pollSave(id);
    if (draft?.status === 'refused') refusedSave('Check', draft.target, draft.cause);
    const row = save && this.parse(save);
    if (!save || !row) return pending;
    this.noteEnd(dealId, row);
    const delivery = deliveryOf(view, undefined, this.runEffects(dealId, row, save, log));
    this.keepDelivery(dealId, id, delivery);
    return { status: 'committed', at: row.at, n: save.events[0].order };
  }

  retry(dealId: string, saveId: string) {
    const log = this.stream(dealId);
    if (!log) throw new Error('There is no shared check stream for this deal');
    const outcome = folderSave(() => log.retry(saveId));
    const { sealed } = outcome.save;
    const row = outcome.status === 'committed' ? this.parse(sealed) : undefined;
    if (row) this.noteEnd(dealId, row);
    const result = saveDelivery(outcome, undefined, row ? this.runEffects(dealId, row, sealed, log) : []);
    this.keepDelivery(dealId, saveId, result.delivery);
    return result;
  }

  private runEffects(dealId: string, row: Row, save?: SealedSave, log?: SharedFirstStream): EffectEvidence[] {
    try {
      return this.effects(dealId, row, save, log);
    } catch (error) {
      const evidence = projectionFailure(save?.saveId ?? dealId, error);
      return save ? [evidence] : [];
    }
  }

  private keepDelivery(dealId: string, id: string, delivery: CheckDelivery) {
    const previous = this.savedDelivery.get(dealId)?.saves.filter((save) => save.id !== id) ?? [];
    const saves = [...previous, ...delivery.saves.filter((save) => save.id === id)];
    this.savedDelivery.set(dealId, { incomplete: delivery.incomplete || saves.length > 0, saves });
  }

  cached(dealId: string) {
    return this.savedRows.get(dealId);
  }

  delivery(dealId: string) {
    return this.savedDelivery.get(dealId);
  }
}
