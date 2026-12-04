import { z } from 'zod';
import { fail, notFound, ok, type Result } from '../domain/result';
import { actionParseFailure } from './action';
import type { ConfirmationRegistry } from './actionConfirmation';
import {
  chosenDealFolder, dealFormNeedsName, droppedFolderPaths, patchDealForm, pickDealFolders, readDealFolder,
  removeWaitingFolder, renameWaitingFolder, restoreDealFolder, waitingFolderOverlap, type DealForm,
} from './dealFolders';
import { sameDealCreation, submitDealForm } from './dealSetup';
import type { ActionOutcome, CatalogRequest } from './dispatchCatalog';
import type { TwinFound } from './dupes';
import type { NewDealDraftSession } from './newDealDraft';
import { closeLocate, locate, openLocate, useLocated } from './relink';
import type { Store } from './store';

// #1739: Load the draft class only after kept text has been initialized by the window.
const draftInput = z.custom<NewDealDraftSession>().refine(async (draft) =>
  draft instanceof (await import('./newDealDraft')).NewDealDraftSession);
const filesInput = z.array(z.custom<File>((file) => typeof File !== 'undefined' && file instanceof File));
const requests = z.discriminatedUnion('name', [
  z.strictObject({ name: z.literal('PickDealFolders'), input: z.strictObject({ draft: draftInput }) }),
  z.strictObject({
    name: z.literal('ScanDealFolder'), input: z.strictObject({ draft: draftInput, path: z.string() }),
  }),
  z.strictObject({
    name: z.literal('ChooseDealFolder'), input: z.strictObject({ draft: draftInput, files: filesInput }),
  }),
  z.strictObject({
    name: z.literal('DropDealFolders'),
    input: z.strictObject({
      draft: draftInput, files: filesInput, entries: z.array(z.strictObject({ name: z.string() })),
    }),
  }),
  z.strictObject({
    name: z.literal('SubmitDealFolders'), input: z.strictObject({ draft: draftInput, typed: z.string() }),
  }),
  z.strictObject({ name: z.literal('BackFromDealTwin'), input: z.strictObject({ receipt: z.uuid() }) }),
  z.strictObject({ name: z.literal('RestoreDealFolder'), input: z.strictObject({ path: z.string() }) }),
  z.strictObject({
    name: z.literal('RenameWaitingFolder'), input: z.strictObject({ path: z.string(), label: z.string() }),
  }),
  z.strictObject({ name: z.literal('RemoveWaitingFolder'), input: z.strictObject({ path: z.string() }) }),
  z.strictObject({ name: z.literal('OpenLocateFolders'), input: z.strictObject({}) }),
  z.strictObject({ name: z.literal('CloseLocateFolders'), input: z.strictObject({}) }),
  z.strictObject({ name: z.literal('LocateDealFolder'), input: z.strictObject({ top: z.string() }) }),
  z.strictObject({ name: z.literal('UseLocatedFolders'), input: z.strictObject({}) }),
]);

export type WindowFolderRequest = z.infer<typeof requests>;
export type WindowFolderOutcome = {
  kind: 'folderWorkflow';
  browse?: true;
  typedTaken?: true;
  done?: true;
  dealId?: string;
};

type Session = { confirmations: ConfirmationRegistry; live: () => boolean };
const folderNames = new Set<string>(requests.options.map((option) => option.shape.name.value));
const outcome = (value: Omit<WindowFolderOutcome, 'kind'> = {}) => ok({ kind: 'folderWorkflow', ...value } as const);
const closed = () => fail(notFound('The folder form is no longer available'));

function openForm(store: Store, draft?: NewDealDraftSession) {
  return draft && !draft.activeFor(store) ? null : store.get().ui.newDeal;
}

// #1739: Local folder inputs and draft handles are accepted only by the owning window catalog.
export function dispatchWindowFolders(store: Store, request: CatalogRequest, session: Session) {
  if (!folderNames.has(request.name)) return;
  return parseFolderRequest(store, request, session);
}

async function parseFolderRequest(store: Store, request: CatalogRequest, session: Session) {
  const parsed = await requests.safeParseAsync({ name: request.name, input: request.input });
  if (!parsed.success) return actionParseFailure(parsed.error);
  if (!session.live()) return closed();
  return runFolderRequest(store, parsed.data, session);
}

async function runFolderRequest(
  store: Store, request: WindowFolderRequest, session: Session,
): Promise<Result<ActionOutcome>> {
  switch (request.name) {
    case 'OpenLocateFolders':
      openLocate(store);
      return outcome();
    case 'CloseLocateFolders':
      closeLocate(store);
      return outcome();
    case 'LocateDealFolder':
      await locate(store, request.input.top, session.live);
      return outcome();
    case 'UseLocatedFolders':
      return useLocated(store);
    case 'BackFromDealTwin':
      return backFromTwin(store, session, request.input.receipt);
  }
  const form = openForm(store, 'draft' in request.input ? request.input.draft : undefined);
  if (!form || form.busy) return closed();
  const existing = form.forDeal ? store.get().deals[form.forDeal] : undefined;
  if (form.forDeal && !existing) return closed();
  switch (request.name) {
    case 'PickDealFolders':
    case 'ScanDealFolder':
    case 'ChooseDealFolder':
    case 'DropDealFolders':
      return takeFolders(store, request, session.live);
    case 'SubmitDealFolders':
      return submitFolders(store, form, request.input, session);
    case 'RestoreDealFolder': {
      const removed = existing?.removed.find((folder) => folder.path === request.input.path);
      if (!existing || !removed || waitingFolderOverlap(form.folders, removed)) return closed();
      await restoreDealFolder(store, existing.id, removed);
      return outcome();
    }
    case 'RenameWaitingFolder':
      patchDealForm(store, { folders: renameWaitingFolder(form.folders, request.input.path, request.input.label) });
      return outcome();
    case 'RemoveWaitingFolder':
      patchDealForm(store, { folders: removeWaitingFolder(form.folders, request.input.path) });
      return outcome();
  }
}

type TakeRequest = Extract<WindowFolderRequest, {
  name: 'PickDealFolders' | 'ScanDealFolder' | 'ChooseDealFolder' | 'DropDealFolders';
}>;

async function takeFolders(store: Store, request: TakeRequest, live: Session['live']) {
  const { draft } = request.input;
  const active = () => {
    const form = openForm(store, draft);
    return live() && !!form && !form.busy;
  };
  const read = (path: string) => scanFolder(store, draft, path, live);
  switch (request.name) {
    case 'PickDealFolders': {
      const selection = pickDealFolders(store, active);
      if (!selection) return outcome({ browse: true });
      const paths = await selection;
      if (active() && paths.length) await draft.readEach(paths, read);
      return outcome();
    }
    case 'ScanDealFolder':
      return outcome((await read(request.input.path)) ? { typedTaken: true } : {});
    case 'ChooseDealFolder': {
      const form = openForm(store, draft);
      if (!form) return closed();
      const folder = chosenDealFolder(store, request.input.files, form.folders);
      if (folder) patchDealForm(store, { error: '', folders: [...form.folders, folder] });
      return outcome();
    }
    case 'DropDealFolders':
      await draft.readEach(droppedFolderPaths(store, request.input.files, request.input.entries), read);
      return outcome();
  }
}

async function scanFolder(store: Store, draft: NewDealDraftSession, path: string, live: Session['live']) {
  const form = openForm(store, draft);
  if (!form || !live()) return;
  const existing = form.forDeal ? store.get().deals[form.forDeal] : undefined;
  if (form.forDeal && !existing) return;
  return readDealFolder(store, draft, form, path, existing, () => live() && !!openForm(store, draft));
}

async function submitFolders(
  store: Store, form: DealForm, { draft, typed }: { draft: NewDealDraftSession; typed: string }, session: Session,
): Promise<Result<ActionOutcome>> {
  const existing = form.forDeal ? store.get().deals[form.forDeal] : undefined;
  if (form.busy || draft.busy() || dealFormNeedsName(form)) return outcome();
  if (form.twinReceipt) void backFromTwin(store, session, form.twinReceipt);
  let typedTaken: true | undefined;
  let preview: Result<ActionOutcome> | undefined;
  const result = await submitDealForm(store, {
    form, typed, existing, active: () => session.live() && !!openForm(store, draft),
    addPath: (path) => scanFolder(store, draft, path, session.live),
    typedTaken: () => { typedTaken = true; },
    onTwin: (twin, reviewed) => { preview = warnAboutTwin(store, draft, twin, reviewed, session, typedTaken); },
  });
  return preview ?? submitted(result, typedTaken);
}

function submitted({ done, deal }: Awaited<ReturnType<typeof submitDealForm>>, typedTaken?: true) {
  return outcome({ ...(done && { done: true }), typedTaken, dealId: deal?.id });
}

// #1739: Back cancels the receipt and keeps the draft. Approval is bound to the displayed form.
async function backFromTwin(store: Store, { confirmations }: Session, receipt: string) {
  if (store.get().ui.newDeal?.twinReceipt !== receipt) return closed();
  patchDealForm(store, { twin: undefined, twinReceipt: undefined });
  return confirmations.confirm(receipt, { kind: 'cancel' });
}

function warnAboutTwin(
  store: Store, draft: NewDealDraftSession, twin: TwinFound, reviewed: DealForm, session: Session, typedTaken?: true,
) {
  const active = () => session.live() && !!openForm(store, draft);
  const preview = session.confirmations.publish('approve', [], async () => {
    if (!active()) return closed();
    const current = openForm(store, draft);
    if (!current || current.twinReceipt !== receipt) return closed();
    if (!sameDealCreation(current, reviewed)) {
      patchDealForm(store, { twin: undefined, twinReceipt: undefined });
      return closed();
    }
    patchDealForm(store, { twin: undefined, twinReceipt: undefined });
    const result = await submitDealForm(store, {
      form: reviewed, typed: '', anyway: true, active, addPath: async () => false, typedTaken: () => {},
    });
    return submitted(result);
  }, { typedTaken });
  const receipt = preview.ok ? preview.value.receipt : undefined;
  patchDealForm(store, { busy: false, ...(receipt && { twin, twinReceipt: receipt }) });
  return preview;
}

// #1739: The control only clears its unsent text when the workflow consumed it.
export function folderRequestTookPath(result: Result<ActionOutcome>) {
  if (!result.ok) return false;
  const value = result.value;
  if (value.kind === 'folderWorkflow') return value.typedTaken;
  if (value.kind === 'confirmation') {
    const { impact } = value;
    return !!impact && typeof impact === 'object' && 'typedTaken' in impact && impact.typedTaken === true;
  }
  return false;
}
