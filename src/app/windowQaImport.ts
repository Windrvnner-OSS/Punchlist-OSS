import { z } from 'zod';
import { IMPORT_FIELDS } from '../domain/importExport';
import { DealId } from '../domain/model';
import { ok } from '../domain/result';
import { ImportQuestions } from './commands/importQuestions';
import { dialogReportsFailure } from './qaImportJournal';
import { QaImportFormSession, type QaImportView } from './qaImportFormSession';
import type { Store } from './store';
import { importChanged, importFileInput, importUpdated, type ImportFormView } from './windowImportForm';

const version = z.int().nonnegative();
const change = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['close', 'unmount']) }),
  z.strictObject({ kind: z.enum(['change', 'startOver', 'ask', 'submit']), version }),
  z.strictObject({ kind: z.literal('load'), version, file: importFileInput }),
  z.strictObject({ kind: z.literal('sheet'), version, sheet: z.string() }),
  z.strictObject({ kind: z.literal('heading'), source: version, text: z.string() }),
  z.strictObject({
    kind: z.literal('column'), version, field: z.enum(IMPORT_FIELDS.map(([field]) => field)),
    value: z.int().nonnegative().nullable(),
  }),
  z.strictObject({ kind: z.literal('mode'), version, mode: z.enum(['merge', 'append']) }),
  z.strictObject({ kind: z.enum(['answered', 'makeLog']), version, checked: z.boolean() }),
  z.strictObject({ kind: z.literal('accept'), version, line: z.int().positive(), questionId: z.string() }),
]);

export type QaImportIntent = z.infer<typeof change>;
export const qaImportRequests = [
  z.strictObject({ name: z.literal('SelectQaImport'), input: z.strictObject({ dealId: DealId }) }),
  z.strictObject({ name: z.literal('OpenQaImport'), input: z.strictObject({ dealId: DealId, fresh: z.boolean() }) }),
  z.strictObject({ name: z.literal('QaImportForm'), input: z.strictObject({ id: z.uuid(), change }) }),
] as const;
type Request = z.infer<(typeof qaImportRequests)[number]>;
export type QaImportFormOutcome = { kind: 'qaImportForm'; form: ImportFormView<QaImportView> };

function selectQaImport(store: Store, dealId: string) {
  const { deals, ui: { dialog } } = store.get();
  if (!deals[dealId]) return importChanged();
  const refused = store.commandAdmission(ImportQuestions.name, dialogReportsFailure);
  if (refused) return refused;
  if (dialog?.kind !== 'importQa' || dialog.dealId !== dealId) {
    store.ui({ dialog: { kind: 'importQa', dealId } });
  }
  return importUpdated();
}

function ownQaDialog(store: Store, dealId: string) {
  const { ui: { dialog }, user, deals } = store.get();
  if (!deals[dealId] || dialog?.kind !== 'importQa' || dialog.dealId !== dealId) return;
  return () => store.get().ui.dialog === dialog && store.get().user?.name === user?.name;
}

// #1739: The window catalog owns the live Q&A form and refuses requests for an earlier preview or mount.
export function windowQaImport(store: Store) {
  let mounted: MountedQaImport | undefined;
  function dispose() {
    mounted?.session.dispose();
    mounted = undefined;
  }
  async function dispatch(request: Request) {
    if (request.name === 'SelectQaImport') return selectQaImport(store, request.input.dealId);
    if (request.name === 'OpenQaImport') {
      const { dealId, fresh } = request.input;
      const ownsDialog = ownQaDialog(store, dealId);
      if (!ownsDialog) return importChanged();
      dispose();
      const session = mountQaImport(store, dealId, fresh, ownsDialog);
      mounted = { session, active: ownsDialog };
      return ok({ kind: 'qaImportForm', form: session.form } as const);
    }
    return changeMounted(mounted, request.input, dispose);
  }
  return { dispatch, dispose };
}

// #1739: Keep the existing fresh-on-crash behavior when an unreadable draft fails during the catalog mount.
function mountQaImport(store: Store, dealId: string, fresh: boolean, ownsDialog: () => boolean) {
  try {
    return new QaImportFormSession(store, dealId, fresh, ownsDialog);
  } catch (error) {
    if (fresh) throw error;
    return new QaImportFormSession(store, dealId, true, ownsDialog);
  }
}

type MountedQaImport = { session: QaImportFormSession; active: () => boolean };
type FormRequest = Extract<Request, { name: 'QaImportForm' }>;

function changeMounted(
  mounted: MountedQaImport | undefined, { id, change }: FormRequest['input'], dispose: () => void,
) {
  if (!mounted || mounted.session.form.id !== id) return importChanged();
  const { session } = mounted;
  if (change.kind === 'unmount') {
    dispose();
    return importUpdated();
  }
  if (!mounted.active() || session.form.current.view.busy === 'importing') return importChanged();
  if (change.kind === 'close') {
    session.close();
    dispose();
    return importUpdated();
  }
  if (change.kind === 'heading') {
    if (change.source !== session.form.current.view.headingSource) return importChanged();
    return session.editHeading(change.text);
  }
  if (!('version' in change) || change.version !== session.form.current.version) return importChanged();
  return applyChange(session, change);
}

type VersionedIntent = Extract<QaImportIntent, { version: number }>;
type SourceIntent = Extract<VersionedIntent, { kind: 'load' | 'sheet' | 'column' }>;

function applySourceChange(session: QaImportFormSession, change: SourceIntent) {
  const { busy, table } = session.form.current.view;
  switch (change.kind) {
    case 'load':
      return !busy && !table ? session.load(change.file) : importChanged();
    case 'sheet':
      return session.sheet(change.sheet);
    case 'column':
      return session.column(change.field, change.value);
  }
}

function applyChange(session: QaImportFormSession, change: VersionedIntent) {
  const { busy, table, offerMakeLog } = session.form.current.view;
  switch (change.kind) {
    case 'ask':
      return busy ? importChanged() : session.ask();
    case 'load':
    case 'sheet':
    case 'column':
      return applySourceChange(session, change);
    case 'change':
      if (!table) return importChanged();
      session.change();
      return importUpdated();
    case 'startOver':
      return table ? session.startOver() : importChanged();
    case 'mode':
      return table ? session.choose({ mode: change.mode }) : importChanged();
    case 'answered':
      return table ? session.choose({ answered: change.checked }) : importChanged();
    case 'makeLog':
      return offerMakeLog ? session.choose({ makeLog: change.checked, touched: true }) : importChanged();
    case 'accept':
      return session.accept(change.line, change.questionId);
    case 'submit':
      return session.submit();
  }
}
