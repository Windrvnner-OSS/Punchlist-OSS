import { z } from 'zod';
import { LAYERS } from '../domain/checklist';
import { ok } from '../domain/result';
import { ChecklistImportSession, type ChecklistImportView } from './checklistImportSession';
import { HeadingRowDraft, type ReadRow } from './listRead';
import type { Store } from './store';
import {
  importChanged, importFileInput, importUpdated, WindowImportForm, type ImportFormView,
} from './windowImportForm';

const position = z.int().nonnegative();
const version = position;
const checked = z.boolean();
const checklistTarget = { layer: z.enum(LAYERS).optional(), name: z.string().optional() };
const checklistIntent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('load'), version, file: importFileInput }),
  z.strictObject({ kind: z.literal('loadDropped'), file: importFileInput }),
  z.strictObject({ kind: z.enum(['setPaste', 'setName']), text: z.string() }),
  z.strictObject({ kind: z.literal('setLayer'), layer: z.enum(LAYERS) }),
  z.strictObject({ kind: z.enum(['setAskSame', 'setAskReword']), checked }),
  z.strictObject({
    kind: z.enum([
      'pasted', 'backToList', 'change', 'startOver', 'chooseHere', 'stopChoosing', 'back', 'close', 'unmount',
    ]),
  }),
  z.strictObject({ kind: z.enum(['chooseColumns', 'readNow', 'next', 'retry', 'retryWording', 'bringIn']), version }),
  z.strictObject({ kind: z.literal('flipBringIn'), version, line: position.positive() }),
  z.strictObject({ kind: z.enum(['flipRemove', 'flipReword']), version, at: position }),
  z.strictObject({ kind: z.literal('setAllWording'), version, checked }),
  z.strictObject({ kind: z.literal('sheet'), tableVersion: version, sheet: z.string() }),
  z.strictObject({ kind: z.literal('heading'), source: version, text: z.string() }),
  z.strictObject({
    kind: z.literal('pickColumn'), version,
    column: z.enum(['item', 'section', 'subsection']), value: position.nullable(),
  }),
]);

export type ChecklistIntent = z.infer<typeof checklistIntent>;
export const checklistImportRequests = [
  z.strictObject({ name: z.literal('SelectChecklistImport'), input: z.strictObject(checklistTarget) }),
  z.strictObject({
    name: z.literal('OpenChecklistImport'), input: z.strictObject({ ...checklistTarget, fresh: z.boolean() }),
  }),
  z.strictObject({
    name: z.literal('ChecklistImport'), input: z.strictObject({ id: z.uuid(), change: checklistIntent }),
  }),
] as const;

export type WindowChecklistRequest = z.infer<(typeof checklistImportRequests)[number]>;
type HeadingView = HeadingRowDraft['view'];
type ChecklistView = ChecklistImportView & { heading?: HeadingView; tableVersion: number; headingSource: number };
export type ChecklistForm = ImportFormView<ChecklistView>;
export type ChecklistFormOutcome = { kind: 'checklistImportForm'; form: ChecklistForm; ready: Promise<void> };

function checklistProjection(session: ChecklistImportSession) {
  let heading: HeadingRowDraft | undefined;
  let accepted = session.view.source.table;
  let tableVersion = 0;
  let headingSource = 0;
  const form = new WindowImportForm<ChecklistView>({ ...session.view, tableVersion, headingSource });
  const publish = () => form.publish({ ...session.view, heading: heading?.view, tableVersion, headingSource });
  const reread: ReadRow = (headerRow, accept) => {
    const { table } = session.view.source;
    return table ? session.reread({ sheet: table.sheet, headerRow }, accept) : Promise.resolve();
  };
  const sync = () => {
    const { source, step } = session.view;
    if (accepted !== source.table) tableVersion++;
    if (accepted?.bytes !== source.table?.bytes || accepted?.sheet !== source.table?.sheet) headingSource++;
    accepted = source.table;
    if (step === 'columns' && accepted) {
      heading ??= new HeadingRowDraft(source.importKey, accepted, publish);
      heading.update(accepted, source.wantedSheet ?? accepted.sheet, reread);
    } else {
      heading?.dispose();
      heading = undefined;
    }
    publish();
  };
  const unsubscribe = session.subscribe(sync);
  sync();
  return {
    form,
    heading: (text: string) => heading?.pick(text, reread),
    dispose: () => {
      unsubscribe();
      heading?.dispose();
      session.dispose();
    },
  };
}

type Projection = ReturnType<typeof checklistProjection>;
type Mounted = { session: ChecklistImportSession; projection: Projection; active: () => boolean };

type ChecklistTarget = Extract<WindowChecklistRequest, { name: 'SelectChecklistImport' }>['input'];

function selectedTarget(store: Store, { layer, name }: ChecklistTarget) {
  const at = store.get().ui.firmChecklist;
  return at?.step === 'import' && at.layer === layer && at.name === name ? at : undefined;
}

function selectChecklistImport(store: Store, target: ChecklistTarget) {
  if (!selectedTarget(store, target)) store.ui({ firmChecklist: { step: 'import', ...target } });
  return importUpdated();
}

export function windowChecklistImport(store: Store) {
  let mounted: Mounted | undefined;
  const dispose = () => {
    mounted?.projection.dispose();
    mounted = undefined;
  };

  function mount(initial: ChecklistTarget & { fresh: boolean }) {
    const at = selectedTarget(store, initial);
    if (!at) return importChanged();
    dispose();
    const session = new ChecklistImportSession(store, initial);
    const projection = checklistProjection(session);
    mounted = { session, projection, active: () => store.get().ui.firmChecklist === at };
    const ready = Promise.resolve(session.start()).then(() => {});
    return ok({ kind: 'checklistImportForm', form: projection.form, ready } as const);
  }

  async function dispatch(request: WindowChecklistRequest) {
    if (request.name === 'SelectChecklistImport') return selectChecklistImport(store, request.input);
    if (request.name === 'OpenChecklistImport') return mount(request.input);
    const { id, change } = request.input;
    if (!mounted || mounted.projection.form.id !== id) return importChanged();
    if (change.kind === 'unmount') {
      dispose();
      return importUpdated();
    }
    if (!mounted.active()) return importChanged();
    return changeChecklist(mounted, change);
  }

  return { dispatch, dispose };
}

type SourceIntent = Extract<ChecklistIntent, {
  kind: 'load' | 'loadDropped' | 'sheet' | 'pickColumn' | 'flipBringIn';
}>;

async function changeSource({ session }: Mounted, change: SourceIntent) {
  const view = session.view;
  const { source, step, work } = view;
  const takingFile = step === 'pick' && !work.busy;
  switch (change.kind) {
    case 'load':
      if (!takingFile) return importChanged();
      await session.load(change.file);
      break;
    case 'loadDropped':
      // A shelf drop is offered once. A kept import takes precedence over the offered file.
      if (takingFile) await session.loadDropped(change.file);
      break;
    case 'sheet':
      if ((step !== 'read' && step !== 'columns') || !source.table?.sheets.includes(change.sheet)) {
        return importChanged();
      }
      await session.reread({ sheet: change.sheet });
      break;
    case 'pickColumn':
      return changeSourceColumn(session, view, change);
    case 'flipBringIn': {
      const chosen = source.omissions.find(({ line }) => line === change.line);
      if (!chosen) return importChanged();
      session.flipBringIn(chosen.position);
      break;
    }
  }
  return importUpdated();
}

function changeSourceColumn(
  session: ChecklistImportSession, { source, step, work }: ChecklistImportSession['view'],
  change: Extract<SourceIntent, { kind: 'pickColumn' }>,
) {
  if (step !== 'columns' || work.busy === 'reading' || !source.table
    || (change.value !== null && change.value >= source.table.columns.length)) {
    return importChanged();
  }
  session.pickColumn(change.column, change.value);
  return importUpdated();
}

type RowIntent = Extract<ChecklistIntent, { kind: 'flipRemove' | 'flipReword' }>;

function changeReviewedRow(session: ChecklistImportSession, { kind, at }: RowIntent) {
  const { review } = session.view.listReview;
  const shown = kind === 'flipReword' ? review?.rewords.some((row) => row.at === at)
    : review?.pairs.some(({ a, b, inAgainst }) => a === at || (!inAgainst && b === at));
  if (!shown) return importChanged();
  session[kind](at);
  return importUpdated();
}

async function changeChecklist(mounted: Mounted, change: ChecklistIntent) {
  const { session, projection: { form } } = mounted;
  if ('version' in change && change.version !== form.current.version) return importChanged();
  if ('tableVersion' in change && change.tableVersion !== form.current.view.tableVersion) return importChanged();
  switch (change.kind) {
    case 'heading':
      if (!form.current.view.heading || change.source !== form.current.view.headingSource) return importChanged();
      await mounted.projection.heading(change.text);
      return importUpdated();
    case 'load':
    case 'loadDropped':
    case 'sheet':
    case 'pickColumn':
    case 'flipBringIn':
      return changeSource(mounted, change);
    case 'flipRemove':
    case 'flipReword':
      return changeReviewedRow(session, change);
    default:
      return sendChecklistIntent(session, change);
  }
}

async function sendChecklistIntent(
  session: ChecklistImportSession, change: Exclude<ChecklistIntent, SourceIntent | RowIntent | { kind: 'heading' }>,
) {
  switch (change.kind) {
    case 'setPaste':
    case 'setName':
      session[change.kind](change.text);
      break;
    case 'setLayer':
      session.setLayer(change.layer);
      break;
    case 'setAskSame':
    case 'setAskReword':
    case 'setAllWording':
      session[change.kind](change.checked);
      break;
    case 'pasted':
      if (session.view.step !== 'pick' || session.view.work.busy) return importChanged();
      await session.pasted();
      break;
    case 'next':
    case 'bringIn':
      if (change.kind === 'next' ? !session.view.canNext : !session.view.canBringIn) return importChanged();
      await session[change.kind]();
      break;
    case 'unmount':
      return importChanged();
    default:
      await session[change.kind]();
  }
  return importUpdated();
}
