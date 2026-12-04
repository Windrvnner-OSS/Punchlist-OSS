import type { ImportField, Mapping } from '../domain/importExport';
import { fail } from '../domain/result';
import { importKey } from './keptImports';
import { HeadingRowDraft, offersSheetPicker, type ReadRow } from './listRead';
import {
  clearQaImport, keepQaImport, loadQaImport, prepareQaImport, qaImportForm, qaImportMakesLog,
  qaSubmissionIdentity, replaceQaImport, submitQaImport, submitRetainedQaImport, summarizeQaImport,
  unreadSummary, previewFields, type QaChoices, type QaKept,
} from './qaImport';
import { QaImportLayout, type QaImportLayoutView } from './qaImportLayout';
import { logChoice } from './qaLog';
import type { Store } from './store';
import { previewImport, type ImportTable } from './transfer';
import { importChanged, importUpdated, WindowImportForm } from './windowImportForm';

function initialChoices() {
  return { path: null, mode: 'merge', answered: false, makeLog: false, touched: false } as const;
}

function tableView(table: ImportTable) {
  const { name, columns, sheets, sheet, proposedByAi } = table;
  return {
    name, columns, sheets, sheet, proposedByAi, rowCount: table.rows.length, offersSheet: offersSheetPicker(table),
  };
}

function prepareView(store: Store, dealId: string, key: string, current: QaKept | null) {
  const file = current && prepareQaImport(current.table, current.choices.mapping);
  const prepared = file?.prepared ?? null;
  const dry = current && prepared?.rows.length
    ? previewImport(
      store, dealId, current.choices.mode, prepared.rows, current.choices.answered, current.choices.accepted,
    )
    : null;
  const plan = {
    ...summarizeQaImport(key, prepared, dry),
    previewRows: file?.previewRows ?? [],
    fields: current ? previewFields(current.choices.mapping) : [],
    unread: unreadSummary(prepared?.unread ?? []),
    leftOut: prepared && {
      skipped: prepared.skipped, badDates: prepared.badDates, unknownValues: prepared.unknownValues,
    },
  };
  return { plan, rows: prepared?.rows ?? [] };
}

export interface QaImportView {
  table: ReturnType<typeof tableView> | null;
  mapping: Mapping | null;
  busy: QaImportBusy;
  wantedSheet?: string;
  warning: string;
  unapplied: ImportField[];
  plan: ReturnType<typeof prepareView>['plan'];
  error: string;
  heading?: HeadingRowDraft['view'];
  headingSource: number;
  canAsk: boolean;
  mode: QaChoices['mode'];
  answered: boolean;
  makeLog: boolean;
  offerMakeLog: boolean;
  canSubmit: boolean;
}
type QaImportBusy = '' | 'reading' | 'asking' | 'importing';
type Choice = Partial<Pick<QaChoices, 'mode' | 'answered' | 'makeLog' | 'touched'>>;

// #1739: Only the mounted form can act on its file, prepared rows and retained submission.
export class QaImportFormSession {
  readonly form: WindowImportForm<QaImportView>;
  private key: string;
  private choices: Omit<QaChoices, 'mapping' | 'accepted'>;
  private submission: string | undefined;
  private layout: QaImportLayout;
  private lastLayout: QaImportLayoutView;
  private heading?: HeadingRowDraft;
  private headingSource = 0;
  private busy: QaImportBusy = '';
  private error = '';
  private active = true;
  private unsubscribe: () => void;
  private preview: ReturnType<typeof prepareView>;

  constructor(private store: Store, private dealId: string, fresh: boolean, private ownsDialog: () => boolean) {
    this.key = importKey.qa(dealId);
    const kept = fresh ? null : qaImportForm(store, dealId);
    this.choices = kept?.choices ?? initialChoices();
    this.submission = fresh ? undefined : qaSubmissionIdentity(this.key);
    this.layout = new QaImportLayout(
      store, kept?.table ?? null, kept?.choices.mapping ?? null, () => this.layoutChanged(), kept?.choices.accepted,
    );
    this.lastLayout = this.layout.view;
    if (this.lastLayout.table) this.setupHeading(this.lastLayout.table);
    this.preview = prepareView(store, dealId, this.key, this.current());
    this.form = new WindowImportForm(this.project());
    let before = store.get();
    this.unsubscribe = store.subscribe((state) => {
      const changed = state.questions !== before.questions || state.tombstones !== before.tombstones
        || state.deals !== before.deals || state.can.layout !== before.can.layout;
      before = state;
      // #1739: Record updates only invalidate a displayed preview. A pending picker can still return its file.
      if (changed && this.layout.view.table && this.live() && this.busy !== 'importing') this.publish();
    });
  }

  private current(): QaKept | null {
    const { table, mapping, accepted } = this.layout.view;
    return table && mapping ? { table, choices: { ...this.choices, mapping, accepted } } : null;
  }

  private project(): QaImportView {
    const { table, mapping, reading, asking, wantedSheet, warning, unapplied, error } = this.layout.view;
    const busy: QaImportBusy = this.busy || (reading ? 'reading' : asking ? 'asking' : '');
    const { plan } = this.preview;
    return {
      table: table && tableView(table), mapping, busy, wantedSheet, warning, unapplied, plan,
      error: this.error || error, heading: this.heading?.view, canAsk: this.store.get().can.layout,
      headingSource: this.headingSource, mode: this.choices.mode,
      answered: this.choices.answered, makeLog: this.choices.makeLog,
      offerMakeLog: logChoice(this.store, this.dealId, this.choices.path) === 'new',
      canSubmit: !busy && !warning && !!plan.total && !plan.dryError && mapping?.text != null,
    };
  }

  private live = () => this.active && this.ownsDialog() && !this.store.quiescing;

  private publish = () => {
    this.preview = prepareView(this.store, this.dealId, this.key, this.current());
    this.form.publish(this.project());
  };

  private checkpoint() {
    const current = this.current();
    if (current) keepQaImport(this.key, current.table, current.choices);
    this.publish();
  }

  private readHeading: ReadRow = (headerRow, accept) => {
    const sheet = this.layout.view.table?.sheet;
    return this.layout.reread({ sheet, headerRow }, accept);
  };

  private setupHeading(table: ImportTable) {
    this.heading?.dispose();
    this.heading = new HeadingRowDraft(this.key, table, this.publish);
  }

  private layoutChanged() {
    if (!this.live()) return;
    const layout = this.layout.view;
    const { table, mapping, wantedSheet, accepted } = layout;
    const changed = table !== this.lastLayout.table || mapping !== this.lastLayout.mapping
      || accepted !== this.lastLayout.accepted;
    const previous = this.lastLayout.table;
    if (table?.bytes !== previous?.bytes || table?.sheet !== previous?.sheet) this.headingSource++;
    this.lastLayout = layout;
    if (table) {
      if (!this.heading) this.setupHeading(table);
      this.heading?.update(table, wantedSheet ?? table.sheet, this.readHeading, () => this.layout.cancelAsk());
    }
    // #1739: Mapping edits are durable even while the next read or proposal is pending.
    if (changed) {
      this.choices.makeLog = qaImportMakesLog(table, mapping, this.choices);
      this.checkpoint();
    } else {
      this.publish();
    }
  }

  dispose() {
    this.active = false;
    this.unsubscribe();
    this.layout.cancel();
    this.heading?.dispose();
  }

  close() {
    this.dispose();
    this.store.ui({ dialog: null });
  }

  change() {
    this.error = '';
    this.heading?.dispose();
    this.heading = undefined;
    this.layout.replace(null);
  }

  async load(file: File) {
    this.error = '';
    this.setBusy('reading');
    const read = await loadQaImport(this.store, this.dealId, file);
    if (!this.live()) return importChanged();
    if (!read.ok) {
      this.error = read.error.message;
      this.setBusy('');
      return read;
    }
    this.setBusy('importing');
    const replaced = await replaceQaImport(this.store, this.key);
    if (!this.live()) return importChanged();
    if (!replaced.ok) {
      this.error = replaced.error.message;
      this.setBusy('');
      return replaced;
    }
    const { table, path, askForLayout } = read.value;
    this.submission = undefined;
    this.choices = { ...this.choices, path, touched: false };
    this.setupHeading(table);
    this.layout.replace(table);
    this.setBusy('');
    if (askForLayout) void this.ask();
    return importUpdated();
  }

  async startOver() {
    this.error = '';
    this.setBusy('importing');
    // #1739: A reset owns the draft until the kept-import worker reports its result.
    this.layout.cancel();
    const cleared = await clearQaImport(this.store, this.key);
    if (!this.live()) return importChanged();
    if (cleared.ok) {
      this.submission = undefined;
      this.choices = initialChoices();
      this.change();
    } else {
      this.error = cleared.error.message;
    }
    this.setBusy('');
    return cleared.ok ? importUpdated() : cleared;
  }

  async ask() {
    const { table } = this.layout.view;
    if (!table || !this.store.get().can.layout) return importChanged();
    const message = await this.layout.ask(table);
    if (this.live() && message !== undefined) {
      this.error = message;
      this.publish();
    }
    return importUpdated();
  }

  async sheet(sheet: string) {
    if (!this.layout.view.table?.sheets.includes(sheet)) return importChanged();
    this.error = '';
    await this.layout.reread({ sheet });
    return importUpdated();
  }

  async editHeading(text: string) {
    if (!this.heading) return importChanged();
    this.error = '';
    this.layout.cancelAsk();
    await this.heading.pick(text, this.readHeading);
    return importUpdated();
  }

  column(field: ImportField, value: number | null) {
    const { table } = this.layout.view;
    if (!table || (value !== null && value >= table.columns.length)) return importChanged();
    this.error = '';
    this.layout.pick(field, value);
    return importUpdated();
  }

  choose(choice: Choice) {
    this.choices = { ...this.choices, ...choice };
    this.checkpoint();
    return importUpdated();
  }

  accept(line: number, questionId: string) {
    const { preview } = this.preview.plan;
    const { table } = this.layout.view;
    const matches = this.choices.mode === 'merge' ? preview?.suggestions : preview?.duplicates;
    const shown = matches?.find((row) => row.line === line && row.questionId === questionId);
    if (!table || !shown) return importChanged();
    this.layout.acceptMatch(table, shown);
    return importUpdated();
  }

  private setBusy(busy: QaImportBusy) {
    this.busy = busy;
    this.form.publish(this.project());
  }

  async submit() {
    const current = this.current();
    if (!current || !this.project().canSubmit) return importChanged();
    this.error = '';
    this.setBusy('importing');
    const result = await this.submitCurrent(current);
    if (!this.live()) return result.ok ? importUpdated() : result;
    if (result.ok) {
      this.close();
      return importUpdated();
    }
    if (result.restore) {
      const { table, choices } = result.restore;
      this.choices = choices;
      this.layout.replace(table, choices.mapping, choices.accepted);
    }
    this.error = result.error.message;
    this.publish();
    this.setBusy('');
    return result;
  }

  private async submitCurrent(current: QaKept): ReturnType<typeof submitQaImport> {
    const { sheet, headerRow } = current.table;
    if (this.submission) {
      return submitRetainedQaImport(this.store, {
        dealId: this.dealId, submission: this.submission, sheet, headerRow, choices: current.choices,
      }, this.live);
    }
    if (qaSubmissionIdentity(this.key)) {
      return fail({ kind: 'conflict', message: 'The saved import changed. Open it again before importing.' });
    }
    const result = await submitQaImport(this.store, this.dealId, current, this.preview.rows, {
      actor: this.store.get().user?.name, live: this.live,
    });
    this.submission = qaSubmissionIdentity(this.key);
    return result;
  }
}
