import type { Deal } from '../domain/model';
import type { MemoryChange } from '../ports';
import { noted } from '../ports/errorNotes';
import { rejectedReply } from './aiFailure';
import { isLostAttachment } from './fileRecovery';
import { withMemoryDirectory } from './memoryDirectory';
import { runMemoryConversation } from './memoryLoop';
import { MEMORY_INSTRUCTIONS } from './memoryTool';

type Request = Omit<Parameters<typeof runMemoryConversation>[0], 'tool' | 'retry' | 'maxIterations'>;
type MemoryAttempt = { text: string; accept: () => void };

export function withMemoryInstructions<T extends { system?: string }>(input: T): T {
  return { ...input, system: [input.system, MEMORY_INSTRUCTIONS].filter(Boolean).join('\n') };
}

/** #411: Restart once so the opening can restore the attachment. Each attempt gets its own memory directory. */
async function readWithAttachmentRecovery<T>(files: Request['files'], read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!files?.length || !isLostAttachment(error)) throw error;
    noted(error, 'restarting a document memory read after its attachment was lost');
    return read();
  }
}

/** Keep changes from accepted document rounds, starting each retry from the last accepted round. */
export function documentMemoryRun(topics: Deal['memory'], maxIterations?: number) {
  const original = new Map(topics.map(({ topic, text }) => [topic, text]));
  const current = new Map(original);
  const changes = new Map<string, MemoryChange>();
  const notes = new Set<string>();

  async function send(input: Request): Promise<MemoryAttempt> {
    const memory = [...current].map(([topic, text]) => ({ topic, text }));
    const attempt = await readWithAttachmentRecovery(input.files, () => withMemoryDirectory(memory, (tool) =>
      runMemoryConversation({ ...input, tool, maxIterations, retry: { retries: 0 } })));
    if (attempt.result.capped) {
      throw rejectedReply(input.model, attempt.result.text, true, 'The turn limit was reached during a memory call.');
    }
    return {
      text: attempt.result.text,
      accept() {
        for (const change of attempt.changes) {
          const { topic, text } = change;
          if (text === null) current.delete(topic);
          else current.set(topic, text);
          if (original.get(topic) === current.get(topic)) changes.delete(topic);
          else changes.set(topic, change);
        }
        for (const note of attempt.notes) notes.add(note);
      },
    };
  }
  return { send, outcome: () => ({ changes: [...changes.values()], notes: [...notes] }) };
}

export type DocumentMemoryRun = ReturnType<typeof documentMemoryRun>;

export function documentMemoryResult(run: DocumentMemoryRun) {
  const { changes, notes } = run.outcome();
  return {
    ...(changes.length ? { memory: changes } : {}),
    ...(notes.length ? { memoryNotes: notes } : {}),
  };
}
