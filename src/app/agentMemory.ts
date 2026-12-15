import { samePerson } from '../domain/names';
import {
  fail, failureText, ok, signedOut, type AgentMemoryChanges, type AppliedAgentMemory, type Failure, type Result,
} from '../domain/result';
import { releaseCheckMemory } from '../backend/checkMemoryHandoff';
import { withoutStopSignal } from '../backend/signInToken';
import { settled } from './settled';
import { notedFailure } from '../ports/errorNotes';
import type { Store } from './store';

export type AgentMemory = AgentMemoryChanges;
export type { AppliedAgentMemory };

type RefusedMemory = (dealId: string, changes: AgentMemoryChanges) => void;
const refusedMemory = new WeakMap<Store, RefusedMemory>();

/** The host hands every refused memory save to its retry queue, whichever command made the edits. */
export function retainRefusedMemory(store: Store, retain: RefusedMemory) {
  refusedMemory.set(store, retain);
}

export async function applyAgentMemory(
  store: Store, dealId: string, { memory, memoryNotes }: AgentMemory, person: string | undefined,
  /** False for a save the retry queue already owns, so a refusal does not queue it a second time. */
  retain = true,
): Promise<Result<AppliedAgentMemory>> {
  const notes = memoryNotes?.length ? { memoryNotes } : {};
  if (!memory?.length) return ok(notes);
  const admit = () => samePerson(store.get().user?.name, person) ? undefined
    : fail(signedOut('Sign-in changed. Run login.'));
  const saved = await settled(() => store.writeAgentMemory(dealId, memory, admit));
  if (!saved.ok) {
    releaseCheckMemory(memory);
    if (retain) refusedMemory.get(store)?.(dealId, { memory, memoryNotes });
    return saved;
  }
  const { opId, unchanged } = saved.value;
  return ok({
    ...notes, memoryTopics: memory.map(({ topic }) => topic), ...(unchanged ? {} : { undoOpId: opId }),
  });
}

/** Keep the operation's own failure and publish the outcome of saving memory alongside it. */
export async function applyFailureMemory(
  store: Store, dealId: string, { agentMemory, ...failure }: Failure, person: string | undefined,
  unfinished = 'The check did not finish.',
): Promise<Failure> {
  if (!agentMemory?.memory?.length && !agentMemory?.memoryNotes?.length) return failure;
  const notes = [...agentMemory.memoryNotes ?? [], unfinished];
  const input = { ...agentMemory, memoryNotes: notes };
  const saved = await withoutStopSignal(() => settled(() => applyAgentMemory(store, dealId, input, person)));
  const memoryNote = saved.ok ? saved.value : {
    memoryNotes: [...notes, `Could not save deal memory: ${failureText(saved.error)}`],
  };
  return { ...failure, memoryNote };
}

export function showAgentMemory(
  store: Store, dealId: string, { memoryTopics, memoryNotes, undoOpId }: AppliedAgentMemory,
) {
  for (const note of memoryNotes ?? []) {
    store.toast(note, 'warn', undefined, false, undefined, undefined, [dealId]);
  }
  if (undoOpId && memoryTopics?.length) {
    const text = `Updated deal memory (${memoryTopics.join(', ')})`;
    store.toast(text, 'done', { label: 'Undo', opId: undoOpId }, false, undefined, undefined, [dealId]);
  }
}

export async function applyBackgroundAgentMemory(
  store: Store, dealId: string, result: AgentMemory, person: string | undefined,
) {
  const saved = await applyAgentMemory(store, dealId, result, person, false);
  if (saved.ok) {
    showAgentMemory(store, dealId, saved.value);
    return true;
  }
  const notes = [...result.memoryNotes ?? [], failureText(saved.error)];
  const visible = store.get().ui.toasts;
  const memoryNotes = notes.filter((text) => !visible.some((toast) =>
    toast.glyph === 'warn' && toast.text === text && toast.dealIds?.includes(dealId)));
  showAgentMemory(store, dealId, { memoryNotes });
  notedFailure(saved, 'saving background deal memory');
  return false;
}
