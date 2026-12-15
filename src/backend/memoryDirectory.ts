import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BetaLocalFilesystemMemoryTool } from '@anthropic-ai/sdk/tools/memory/node';
import { PARTIES_TOPIC } from '../domain/dealMemory';
import type { Deal } from '../domain/model';
import type { MemoryChange } from '../ports';
import { makeStagingFolder } from './temporaryFile.mjs';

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
function writeTopics(root: string, topics: Topics) {
  const filed = new Map<string, string>();
  const lowered = new Set<string>();
  const hidden = new Set<string>();
  const notes: string[] = [];
  for (const { topic, text } of topics) {
    if (topic === PARTIES_TOPIC) continue;
    const problem = unfilable(topic, lowered);
    if (problem) {
      hidden.add(topic);
      notes.push(`Memory topic "${topic}" was not shown to the model and is unchanged: ${problem}.`);
      continue;
    }
    lowered.add(topic.toLowerCase());
    fs.writeFileSync(path.join(root, topic), text, 'utf8');
    filed.set(topic, text);
  }
  return { filed, hidden, notes };
}

/** The topics now in `root`, and a note for every entry that cannot be read back as a topic. */
function readTopics(root: string, hidden: Set<string>) {
  const now = new Map<string, string>();
  const notes: string[] = [];
  const collided = new Map<string, string>();
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith(SDK_TEMPORARY)) continue;
    if (hidden.has(entry.name)) {
      collided.set(entry.name, fs.readFileSync(path.join(root, entry.name), 'utf8'));
      notes.push(`Memory entry "${entry.name}" was not kept: its topic was not shown to the model.`);
      continue;
    }
    if (entry.isFile() && !entry.name.startsWith('.') && entry.name !== PARTIES_TOPIC) {
      now.set(entry.name, fs.readFileSync(path.join(root, entry.name), 'utf8'));
      continue;
    }
    notes.push(`Memory entry "${entry.name}" was not kept: a topic is one plain file directly under /memories.`);
  }
  return { now, notes, collided };
}

/** What differs between the topics the run started with and the topics it left. */
function changesBetween(before: Map<string, string>, now: Map<string, string>): MemoryChange[] {
  const changes: MemoryChange[] = [];
  for (const [topic, text] of now) if (before.get(topic) !== text) changes.push({ topic, text });
  for (const topic of before.keys()) if (!now.has(topic)) changes.push({ topic, text: null });
  return changes;
}

/**
 * A file now sits under the name of a topic the model was not shown. If a deleted topic's text is the text of such a
 * file, the model renamed it onto that name and the text would be lost, so that deletion is not applied (#1739).
 */
function keepRenamedTopics(
  changes: MemoryChange[], collided: Map<string, string>, before: Map<string, string>,
): { changes: MemoryChange[]; notes: string[] } {
  const moved = new Set(collided.values());
  const renamed = (change: MemoryChange) => change.text === null && moved.has(before.get(change.topic) ?? '');
  const notes = changes.filter(renamed).map(({ topic }) =>
    `Memory topic "${topic}" was kept: it was renamed onto the name of a topic the model was not shown.`);
  return { changes: changes.filter((change) => !renamed(change)), notes };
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
    const end = readTopics(root, start.hidden);
    const kept = keepRenamedTopics(changesBetween(start.filed, end.now), end.collided, start.filed);
    return { result, changes: kept.changes, notes: [...start.notes, ...end.notes, ...kept.notes] };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
