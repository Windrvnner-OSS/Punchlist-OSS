import { fail, type Result } from '../domain/result';
import type { Deal } from '../domain/model';
import type { MemoryChange } from '../ports';
import { noted } from '../ports/errorNotes';
import { rejectedReply } from './aiFailure';
import { isLostAttachment } from './fileRecovery';
import { withMemoryDirectory } from './memoryDirectory';
import { runMemoryConversation } from './memoryLoop';
import { MEMORY_INSTRUCTIONS } from './memoryTool';

type Request = Omit<Parameters<typeof runMemoryConversation>[0], 'tool' | 'retry' | 'maxIterations'>;

export function withMemoryInstructions<T extends { system?: string }>(input: T): T {
  return { ...input, system: [input.system, MEMORY_INSTRUCTIONS].filter(Boolean).join('\n') };
}

/** #411: Restart once so the opening can restore the attachment. Each attempt gets its own memory directory. */
async function readWithAttachmentRecovery<T>(
  files: Request['files'], read: () => Promise<T>, errorOf: (attempt: T) => unknown,
): Promise<T> {
  const attempt = await read();
  const error = errorOf(attempt);
  if (!files?.length || !isLostAttachment(error)) return attempt;
  noted(error, 'restarting a document memory read after its attachment was lost');
  return read();
}

/** Return the failed attempt for directory readback before rethrowing its original error. */
async function readMemoryAttempt(
  input: Request, tool: Parameters<typeof runMemoryConversation>[0]['tool'], maxIterations: number | undefined,
) {
  try {
    const result = await runMemoryConversation({ ...input, tool, maxIterations, retry: { retries: 0 } });
    if (!result.capped) return { ok: true as const, text: result.text };
    const error = rejectedReply(input.model, result.text, true, 'The turn limit was reached during a memory call.');
    return { ok: false as const, error: Object.assign(error, { retryable: false }) };
  } catch (error) {
    return { ok: false as const, error };
  }
}

/** Keep changes from accepted document rounds, starting each retry from the last accepted round. */
export function documentMemoryRun(topics: Deal['memory'], maxIterations?: number) {
  const original = new Map(topics.map(({ topic, text }) => [topic, text]));
  const current = new Map(original);
  const changes = new Map<string, MemoryChange>();
  const notes = new Set<string>();
  let pending: { changes: MemoryChange[]; notes: string[] } | undefined;

  function accept(attempt: { changes: MemoryChange[]; notes: string[] }) {
    for (const change of attempt.changes) {
      const { topic, text } = change;
      if (text === null) current.delete(topic);
      else current.set(topic, text);
      if (original.get(topic) === current.get(topic)) changes.delete(topic);
      else changes.set(topic, change);
    }
    for (const note of attempt.notes) notes.add(note);
  }

  async function send(input: Request) {
    // A fresh attempt starts from the accepted rounds, dropping the failed attempt's edits.
    pending = undefined;
    const memory = [...current].map(([topic, text]) => ({ topic, text }));
    const read = () => withMemoryDirectory(memory, (tool) => readMemoryAttempt(input, tool, maxIterations));
    const attempt = await readWithAttachmentRecovery(input.files, read, ({ result }) =>
      result.ok ? undefined : result.error);
    pending = attempt;
    if (!attempt.result.ok) throw attempt.result.error;
    return { text: attempt.result.text, accept: () => acceptCurrent(attempt) };
  }

  function acceptCurrent(attempt = pending) {
    if (!attempt || pending !== attempt) return;
    accept(attempt);
    pending = undefined;
  }

  function outcome() {
    // No retry followed the final attempt, so its writes survive a failed or cut-off reply.
    acceptCurrent();
    return { changes: [...changes.values()], notes: [...notes] };
  }

  return { send, outcome };
}

export type DocumentMemoryRun = ReturnType<typeof documentMemoryRun>;

export function documentMemoryResult(run: DocumentMemoryRun) {
  const { changes, notes } = run.outcome();
  return {
    ...(changes.length ? { memory: changes } : {}),
    ...(notes.length ? { memoryNotes: notes } : {}),
  };
}

/** Attach accepted writes without replacing a document operation's failure. */
export function withDocumentMemoryFailure<T>(result: Result<T>, run: DocumentMemoryRun): Result<T> {
  if (result.ok) return result;
  const agentMemory = documentMemoryResult(run);
  return agentMemory.memory || agentMemory.memoryNotes ? fail({ ...result.error, agentMemory }) : result;
}
