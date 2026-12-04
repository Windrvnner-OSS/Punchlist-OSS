import { samePerson } from '../domain/names';
import { z } from 'zod';
import { fail, ok, rejected, type Result } from '../domain/result';
import { actionParseFailure } from './action';
import { checkedComposerChips, dealCopied } from './attachments';
import { CreateQuestion } from './commands/questions';
import { composerDrafts, composerText, composerVersion, launchSlotOf, setComposerText } from './composerDrafts';
import { conversationIntakePending, submitConversation } from './conversationIntake';
import { convKey, filesDealOf, scopeHash, scopeValid, type Scope } from './conversationScope';
import type { CatalogRequest } from './dispatchCatalog';
import { flushKeptDraftsResult, moveKey } from './keptText';
import { reportDraftRefusal } from './windowCheckpointOutcome';
import {
  boxWithRefused, interruptedNow, keptForRetry, setLogQuestion, showsLogQuestion, takeFromBox,
} from './refusedCommands';
import type { Store } from './store';
import { windowCatalog, type WindowCatalog } from './windowCatalog';
import { scopeInput } from './windowConversationScope';

const composerInput = z.strictObject({ scope: scopeInput, launchSlot: z.string().min(1).optional() });
export type ComposerSubmission = z.infer<typeof composerInput>;
export type ComposerSent = { kind: 'composerSent'; navigation?: string; sent: boolean };

const unavailable = () => fail(rejected('This conversation cannot be sent'));
const noChange = () => ok<ComposerSent>({ kind: 'composerSent', sent: false });
const sending = new WeakMap<Store, Set<string>>();

export async function dispatchComposerSend(
  store: Store, request: CatalogRequest, live: () => boolean,
): Promise<Result<ComposerSent>> {
  const parsed = composerInput.safeParse(request.input);
  if (!parsed.success) return actionParseFailure(parsed.error);
  const { scope, launchSlot } = parsed.data;
  const key = convKey(scope);
  const actor = store.get().user?.name;
  const current = () => {
    const state = store.get();
    const destination = filesDealOf(state, scope);
    return live() && !!actor && samePerson(state.user?.name, actor) && !store.readOnly()
      && scopeValid(state, scope) === true && !(destination && dealCopied(store, destination));
  };
  if (!current()) return noChange();
  if (!ownsLaunchSlot(scope, launchSlot)) return unavailable();
  const active = sending.get(store) ?? new Set<string>();
  sending.set(store, active);
  if (!composerText(key).trim() || active.has(key) || conversationIntakePending(store, key)) return noChange();
  const destination = filesDealOf(store.get(), scope);
  const chips = await checkedComposerChips(store, key, current, (chip) => chip.dealId === destination);
  if (!chips || !current() || !ownsLaunchSlot(scope, launchSlot)) return noChange();
  if (scope.kind === 'deal' && showsLogQuestion(key, composerText(key))) {
    return logQuestion(store, scope.dealId, key);
  }
  if (active.has(key) || conversationIntakePending(store, key) || !composerText(key).trim()) return noChange();
  // #1739: Keep the claim until the acknowledged snapshot has settled in the composer.
  active.add(key);
  try {
    return await sendComposer(store, parsed.data, key, chips, live, actor);
  } finally {
    active.delete(key);
  }
}

function ownsLaunchSlot(scope: Scope, slot?: string) {
  if (slot === undefined) return true;
  return (scope.kind === 'all' || scope.kind === 'deal') && !!scope.conv
    && slot === launchSlotOf(scope) && composerDrafts().next.get(slot) === scope.conv;
}

async function sendComposer(
  store: Store, { scope, launchSlot }: ComposerSubmission, key: string,
  chips: NonNullable<Awaited<ReturnType<typeof checkedComposerChips>>>, live: () => boolean, actor: string | undefined,
): Promise<Result<ComposerSent>> {
  const version = composerVersion(key);
  const attachments = chips.map(({ doc, docId }) => ({ doc, docId }));
  const input = { scope, text: composerText(key), attachments };
  const result = await submitConversation(store, input, { checked: true, live });
  if (!result.ok) return result;
  // #1739: A recovered copy or replacement account may now own the composer.
  if (moveKey(key) !== key || !samePerson(store.get().user?.name, actor) || !live()) return noChange();
  if (composerVersion(key) === version) setComposerText(key, '');
  const sent = new Set(chips.map(({ id }) => id));
  store.ui((ui) => ({ attachments: ui.attachments.filter((chip) => chip.conv !== key || !sent.has(chip.id)) }));
  const launched = launchSlot && ownsLaunchSlot(scope, launchSlot);
  if (launched) composerDrafts().next.delete(launchSlot);
  const saved = flushKeptDraftsResult();
  if (!saved.ok) reportDraftRefusal(store, saved.error);
  return ok({ kind: 'composerSent', sent: true, ...(launched ? { navigation: scopeHash(scope) } : {}) });
}

async function logQuestion(store: Store, dealId: string, key: string): Promise<Result<ComposerSent>> {
  const { send: question, rest, held } = takeFromBox(key, composerText(key).trim());
  if (!question) return noChange();
  if (!held) setLogQuestion(key, false);
  setComposerText(key, rest);
  store.ui({});
  // #955: A refused question comes back ahead of later typing unless the journal already offers Retry.
  const before = interruptedNow(store);
  const result = await store.dispatch(CreateQuestion, { dealId, text: question }, {
    idempotencyKey: 'ask-addq-' + dealId, noRetry: true,
  });
  if (result.ok || keptForRetry(store, before, dealId, question)) {
    return ok({ kind: 'composerSent', sent: true });
  }
  if (result.error.kind === 'invalid') store.toast(result.error.message, 'warn');
  setComposerText(key, boxWithRefused(key, question, composerText(key)));
  return result;
}

type SendView = {
  launchSlot?: string;
  navigate(hash: string): void;
  sending?(): void;
  textChanged?(): void;
  refused?(): void;
};

export async function sendTyped(
  store: Store, scope: Scope, view: SendView, catalog: WindowCatalog = windowCatalog(store),
) {
  const result = await catalog.dispatch({
    name: 'SubmitConversation', input: { scope, launchSlot: view.launchSlot },
  });
  if (!result.ok) {
    view.textChanged?.();
    view.refused?.();
    return;
  }
  if (result.value.kind !== 'composerSent' || !result.value.sent) return;
  view.textChanged?.();
  view.sending?.();
  if (result.value.navigation) view.navigate(result.value.navigation);
}
