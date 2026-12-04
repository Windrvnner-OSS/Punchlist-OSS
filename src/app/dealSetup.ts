import { fail, notFound, rejected, resultValue } from '../domain/result';
import { settled } from './settled';
import { CreateDeal } from './commands/deals';
import { createdRecord } from './createdRecord';
import { addDealFolders, folderListed, patchDealForm, type DealForm } from './dealFolders';
import { likelyTwin, type TwinFound } from './dupes';
import { sameConfirmationValue } from './confirmationValues';
import type { Store } from './store';
import type { Deal } from '../domain/model';

/** Check the folders as well as the name and counterparty before creating a deal. */
export async function findDealTwin(store: Store, form: Pick<DealForm, 'name' | 'counterparty' | 'folders'>) {
  const { folders } = form;
  const folderPaths = folders.map(({ path }) => path);
  const room = folders.length && store.services.docs.sameRoom
    ? await store.services.docs.sameRoom(folderPaths, Object.keys(store.get().deals))
    : null;
  const twin = likelyTwin(store.get(), form, room ? resultValue(room) : []);
  if (!twin) return null;
  return { dealId: twin.deal.id, ...(twin.room ? { room: twin.room } : {}), named: twin.named } satisfies TwinFound;
}

export async function createDealFromForm(store: Store, form: DealForm, active = () => true) {
  const { name, folders, kinds, counterparty } = form;
  const result = await store.dispatch(CreateDeal, {
    name, folders, ...kinds, indexHere: true,
    ...(counterparty?.trim() ? { counterparty } : {}),
  }, { idempotencyKey: 'nd-create', quiet: true, admit: () => active() ? undefined : changedForm() });
  if (!result.ok) {
    const { error } = result;
    const message = error.kind === 'invalid' ? Object.values(error.fields ?? {})[0] ?? error.message : error.message;
    return { message };
  }
  const deal = createdRecord(store.get(), result.value.opId, 'deals');
  if (deal) return { deal };
  return { message: 'The deal was created but could not be opened. Find it in the list on the left.' };
}

type DealFormSubmit = {
  form: DealForm;
  /** the path field as it stands: a path typed but not yet added is part of the deal */
  typed: string;
  /** the deal the Folders dialog adds to; none on the New deal form */
  existing?: Deal;
  /** the deal-twin ask was answered: create it anyway */
  anyway?: boolean;
  /** reads a path into the form, through its kept draft; false or nothing when it was not added */
  addPath: (path: string) => Promise<boolean | undefined>;
  /** the typed path is now on the form, so its field can be cleared */
  typedTaken: () => void;
  active?: () => boolean;
  onTwin?: (twin: TwinFound, reviewed: DealForm) => void;
};

/**
 * Create, or Add and Index: add the typed path first (#36), then add the folders to the deal, or ask about a
 * likely twin, or create the deal. The form stays busy from the press until the deal is written. Done is false
 * when the form stays open (a failed read, a twin to ask about, or an error it now shows).
 */
export async function submitDealForm(store: Store, submit: DealFormSubmit): Promise<{ done: boolean; deal?: Deal }> {
  try {
    return await submitSteps(store, submit);
  } catch (error) {
    // the form stays busy on success on purpose, so a step that rejects must end it here (#1632)
    if (!submit.active || submit.active()) {
      patchDealForm(store, { busy: false, error: error instanceof Error ? error.message : String(error) });
    }
    return { done: false };
  }
}

async function submitSteps(store: Store, submit: DealFormSubmit): Promise<{ done: boolean; deal?: Deal }> {
  const { form, existing, active } = submit;
  patchDealForm(store, { busy: true, error: '' });
  const taken = await takeTypedPath(submit);
  if (active && !active()) return { done: false };
  if (!taken) {
    patchDealForm(store, { busy: false });
    return { done: false };
  }
  const folders = store.get().ui.newDeal?.folders ?? form.folders;
  if (!existing) return createReviewedDeal(store, submit, { ...form, folders });
  const result = await addDealFolders(store, existing.id, folders, active);
  if (result.ok) return { done: true };
  if (!active || active()) patchDealForm(store, { busy: false, error: result.error.message });
  return { done: false };
}

async function createReviewedDeal(store: Store, submit: DealFormSubmit, reviewed: DealForm) {
  const { active, anyway, onTwin } = submit;
  const current = () => (!active || active()) && sameDealCreation(store.get().ui.newDeal, reviewed);
  if (!current()) return refuseChangedForm(store, submit);
  if (!anyway) {
    const twin = await findDealTwin(store, reviewed);
    if (!current()) return refuseChangedForm(store, submit);
    if (twin) {
      if (onTwin) onTwin(twin, reviewed);
      else patchDealForm(store, { busy: false, twin });
      return { done: false };
    }
  }
  const { deal, message } = await createDealFromForm(store, reviewed, current);
  if (active && !active()) return { done: false };
  if (deal) return { done: true, deal };
  patchDealForm(store, { busy: false, error: message });
  return { done: false };
}

const changedFormMessage = 'The deal changed. Review the current form before creating it.';

function changedForm() {
  return fail(notFound(changedFormMessage));
}

function refuseChangedForm(store: Store, { active }: DealFormSubmit) {
  if (!active || active()) patchDealForm(store, { busy: false, error: changedFormMessage });
  return { done: false };
}

// #1739: Only fields used by creation bind the duplicate review to the form.
export function sameDealCreation(current: DealForm | null, reviewed: DealForm) {
  if (!current || current.forDeal !== reviewed.forDeal) return false;
  const fields = ({ name, counterparty, kinds, folders }: DealForm) => ({ name, counterparty, kinds, folders });
  return sameConfirmationValue(fields(current), fields(reviewed));
}

/** A typed path already listed needs no read. False when it could not be read, and the form stops. */
async function takeTypedPath({ form, existing, typed, addPath, typedTaken }: DealFormSubmit) {
  const path = typed.trim();
  if (!path) return true;
  const listed = folderListed([...form.folders, ...(existing?.folders ?? [])], path);
  if (!listed && !(await addPath(path))) return false;
  typedTaken();
  return true;
}

// #1739: Capture the repository's observation once, when the first confirmation starts.
function readDeleteObservation(store: Store, dealId?: string) {
  const repo = store.services.repo;
  return repo.seen ? settled(() => repo.seen!(dealId)) : undefined;
}

export async function requireDeleteObservation(store: Store, dealId: string) {
  const read = await readDeleteObservation(store, dealId);
  return read ?? fail(rejected('This folder cannot observe the deal before deleting it'));
}

/** Keep the snapshot taken at the first confirmation, while later edits can still land on another PC. */
export async function openDeleteDeal(store: Store, dealId: string) {
  const repo = store.services.repo;
  store.ui({ deleteDeal: { dealId, typed: '', error: '', ...(repo.seen ? { reading: true } : {}) } });
  const result = await readDeleteObservation(store);
  const dialog = store.get().ui.deleteDeal;
  if (!result || dialog?.dealId !== dealId || dialog.seen) return;
  if (!result.ok) {
    store.ui({ deleteDeal: null });
    store.toast(result.error.message, 'warn', undefined, false, undefined, undefined, [dealId]);
    return;
  }
  store.ui({ deleteDeal: { ...dialog, reading: undefined, seen: result.value } });
}
