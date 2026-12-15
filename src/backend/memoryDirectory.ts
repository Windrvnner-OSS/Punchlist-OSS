import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BetaLocalFilesystemMemoryTool } from '@anthropic-ai/sdk/tools/memory/node';
import { PARTIES_TOPIC } from '../domain/dealMemory';
import type { Deal } from '../domain/model';
import { makeStagingFolder } from './temporaryFile.mjs';

/** One topic the run changed: its new text, or `null` when the run deleted it. */
export type MemoryChange = { topic: string; text: string | null };

type Topics = Deal['memory'];

/** The SDK's own backup files while it writes; they are never a topic. */
const SDK_TEMPORARY = '.tmp-';

/**
 * A topic is a file in the run's directory, so its name must be one plain file name, and two names must not differ
 * only by case (one disk file would hold both). A topic that cannot be a file stays as it is in the deal and is named
 * in the run's notes (#1739). The parties list is not a memory file: it is returned in the run's reply (#1739).
 */
function unfilable(topic: string, filed: Set<string>): string | undefined {
  if (/[\\/]/.test(topic) || topic.startsWith('.')) return 'its name is not one plain file name';
  if (filed.has(topic.toLowerCase())) return 'its name differs from another topic only by capitals';
  return undefined;
}

/** Write each topic that can be a file into `root`; the others are named in the returned notes. */
function writeTopics(root: string, topics: Topics): { filed: Map<string, string>; notes: string[] } {
  const filed = new Map<string, string>();
  const lowered = new Set<string>();
  const notes: string[] = [];
  for (const { topic, text } of topics) {
    if (topic === PARTIES_TOPIC) continue;
    const problem = unfilable(topic, lowered);
    if (problem) {
      notes.push(`Memory topic "${topic}" was not shown to the model and is unchanged: ${problem}.`);
      continue;
    }
    lowered.add(topic.toLowerCase());
    fs.writeFileSync(path.join(root, topic), text, 'utf8');
    filed.set(topic, text);
  }
  return { filed, notes };
}

/** The topics now in `root`, and a note for every entry that cannot be read back as a topic. */
function readTopics(root: string): { now: Map<string, string>; notes: string[] } {
  const now = new Map<string, string>();
  const notes: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith(SDK_TEMPORARY)) continue;
    if (entry.isFile() && !entry.name.startsWith('.') && entry.name !== PARTIES_TOPIC) {
      now.set(entry.name, fs.readFileSync(path.join(root, entry.name), 'utf8'));
      continue;
    }
    notes.push(`Memory entry "${entry.name}" was not kept: a topic is one plain file directly under /memories.`);
  }
  return { now, notes };
}

/** What differs between the topics the run started with and the topics it left. */
function changesBetween(before: Map<string, string>, now: Map<string, string>): MemoryChange[] {
  const changes: MemoryChange[] = [];
  for (const [topic, text] of now) if (before.get(topic) !== text) changes.push({ topic, text });
  for (const topic of before.keys()) if (!now.has(topic)) changes.push({ topic, text: null });
  return changes;
}

/**
 * Run `run` with the SDK's own memory tool on a fresh directory holding the deal's memory topics, as the docs have a
 * client keep memory, and give back only the topics the run changed. The directory is removed afterwards (#1739).
 */
export async function withMemoryDirectory<T>(
  topics: Topics,
  run: (tool: BetaLocalFilesystemMemoryTool, directory: string) => Promise<T>,
): Promise<{ result: T; changes: MemoryChange[]; notes: string[] }> {
  const directory = makeStagingFolder(os.tmpdir());
  try {
    const tool = await BetaLocalFilesystemMemoryTool.init(directory);
    const root = path.join(directory, 'memories');
    const start = writeTopics(root, topics);
    const result = await run(tool, directory);
    const end = readTopics(root);
    return { result, changes: changesBetween(start.filed, end.now), notes: [...start.notes, ...end.notes] };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
