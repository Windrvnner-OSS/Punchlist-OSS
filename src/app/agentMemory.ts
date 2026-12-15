import { samePerson } from '../domain/names';
import { fail, ok, signedOut, type Result } from '../domain/result';
import type { MemoryChange } from '../ports';
import { notedFailure } from '../ports/errorNotes';
import type { Store } from './store';

export type AgentMemory = { memory?: MemoryChange[]; memoryNotes?: string[] };
export type AppliedAgentMemory = { memoryTopics?: string[]; memoryNotes?: string[]; undoOpId?: string };

export async function applyAgentMemory(
  store: Store, dealId: string, { memory, memoryNotes }: AgentMemory, person: string | undefined,
): Promise<Result<AppliedAgentMemory>> {
  const notes = memoryNotes?.length ? { memoryNotes } : {};
  if (!memory?.length) return ok(notes);
  const admit = () => samePerson(store.get().user?.name, person) ? undefined
    : fail(signedOut('Sign-in changed. Run login.'));
  const saved = await store.writeAgentMemory(dealId, memory, admit);
  if (!saved.ok) return saved;
  const { opId, unchanged } = saved.value;
  return ok({
    ...notes, memoryTopics: memory.map(({ topic }) => topic), ...(unchanged ? {} : { undoOpId: opId }),
  });
}

export async function applyBackgroundAgentMemory(
  store: Store, dealId: string, result: AgentMemory, person: string | undefined,
) {
  const saved = await applyAgentMemory(store, dealId, result, person);
  for (const note of result.memoryNotes ?? []) {
    store.toast(note, 'warn', undefined, false, undefined, undefined, [dealId]);
  }
  if (!saved.ok) {
    notedFailure(saved, 'saving background check memory');
    return;
  }
  const { memoryTopics, undoOpId } = saved.value;
  if (undoOpId && memoryTopics?.length) {
    const text = `Updated deal memory (${memoryTopics.join(', ')})`;
    store.toast(text, 'done', { label: 'Undo', opId: undoOpId }, false, undefined, undefined, [dealId]);
  }
}
