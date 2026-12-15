import type { Deal } from '../domain/model';
import type { MemoryChange } from '../ports';
import { withMemoryDirectory } from './memoryDirectory';
import { runMemoryConversation } from './memoryLoop';

type Request = Omit<Parameters<typeof runMemoryConversation>[0], 'tool' | 'retry'>;
type MemoryAttempt = { text: string; accept: () => void };

/** Keep changes from accepted document rounds, starting each retry from the last accepted round. */
export function keyInformationMemoryRun(topics: Deal['memory']) {
  const original = new Map(topics.map(({ topic, text }) => [topic, text]));
  const current = new Map(original);
  const changes = new Map<string, MemoryChange>();
  const notes = new Set<string>();

  async function send(input: Request): Promise<MemoryAttempt> {
    const memory = [...current].map(([topic, text]) => ({ topic, text }));
    const attempt = await withMemoryDirectory(memory, (tool) =>
      runMemoryConversation({ ...input, tool, retry: { retries: 0 } }));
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

export type LookupMemoryRun = ReturnType<typeof keyInformationMemoryRun>;
