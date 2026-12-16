import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BetaLocalFilesystemMemoryTool } from '@anthropic-ai/sdk/tools/memory/node';
import { PARTIES_TOPIC } from '../domain/dealMemory';
import { chained, isKind } from '../domain/errors';
import type { Deal } from '../domain/model';
import { errorText } from '../domain/result';
import type { MemoryChange } from '../ports';
import { noted } from '../ports/errorNotes';
import { makeStagingFolder } from './temporaryFile.mjs';

type Topics = Deal['memory'];
type DealMemoryFolder = { id: string; memory: Topics };
export type MemorySource = Topics | { deals: DealMemoryFolder[] };

/** The SDK's own backup files while it writes; they are never a topic. */
const SDK_TEMPORARY = '.tmp-';

const pathSeparator = /[\\/]/;
const windowsPunctuation = /[<>:"|?*]/;
const isControl = (character: string) => character.charCodeAt(0) < 32;

// Win32 file names cannot include device names or stream separators, and may lose edge spaces and periods.
function invalidWindowsName(topic: string): boolean {
  const device = /^(?:con|prn|aux|nul|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i;
  return windowsPunctuation.test(topic) || /^ |[ .]$/.test(topic) || device.test(topic)
    || [...topic].some(isControl);
}

/**
 * A topic is a file in the run's directory, so its name must be one plain file name, and two names must not differ
 * only by case (one disk file would hold both). A topic that cannot be a file stays as it is in the deal and is named
 * in the run's notes (#1739). The parties list is not a memory file: it is returned in the run's reply (#1739).
 */
function unfilable(topic: string, occupied: Set<string>): string | undefined {
  if (!topic || pathSeparator.test(topic) || topic.startsWith('.')) return 'its name is not one plain file name';
  if (Buffer.from(topic).toString() !== topic) return 'its name cannot be encoded as a file name';
  if (os.platform() === 'win32' && invalidWindowsName(topic)) return 'its name is not a Windows file name';
  if (topic === PARTIES_TOPIC) return 'the parties topic is managed separately';
  if (occupied.has(topic.toLowerCase())) return 'its name differs from another topic only by capitals';
  return undefined;
}

/** Only filename refusals leave the topic unstaged. Other write failures still fail the run. */
function refusedFilename(error: unknown): boolean {
  return isKind(error, 'ENAMETOOLONG', 'EINVAL', 'ERR_INVALID_ARG_VALUE');
}

function stageTopic(root: string, topic: string, text: string): string | undefined {
  try {
    fs.writeFileSync(path.join(root, topic), text, { encoding: 'utf8', flag: 'wx' });
    return undefined;
  } catch (error) {
    if (!refusedFilename(error)) throw chained(`Staging memory topic "${topic}"`, error);
    noted(error, `Staging memory topic "${topic}"`);
    return errorText(error);
  }
}

/** Write each topic that can be a file into `root`; the others are named in the returned notes. */
function writeTopics(root: string, topics: Topics) {
  const filed = new Map<string, string>();
  const hidden = new Set(topics.some(({ topic }) => topic === PARTIES_TOPIC) ? [PARTIES_TOPIC] : []);
  const lowered = new Set(hidden);
  const notes: string[] = [];
  for (const { topic, text } of topics) {
    if (topic === PARTIES_TOPIC) continue;
    const problem = unfilable(topic, lowered) ?? stageTopic(root, topic, text);
    if (problem) {
      hidden.add(topic);
      notes.push(`Memory topic "${topic}" was not shown to the model and is unchanged: ${problem}.`);
      continue;
    }
    lowered.add(topic.toLowerCase());
    filed.set(topic, text);
  }
  return { filed, hidden, notes };
}

/** The topics now in `root`, and a note for every entry that cannot be read back as a topic. */
function readTopics(root: string, hidden: Set<string>) {
  const now = new Map<string, string>();
  const notes: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith(SDK_TEMPORARY)) continue;
    if (hidden.has(entry.name)) {
      notes.push(`Memory entry "${entry.name}" was not kept: its topic was not shown to the model.`);
      continue;
    }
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

/** Check the projected name before an SDK command can create a file or remove a rename's source (#1739). */
function destinationProblem(root: string, destination: string, hidden: Set<string>): string | undefined {
  // Match the SDK's path projection. The SDK still validates the path before any write.
  const prefix = '/memories';
  if (!destination.startsWith(prefix)) return 'its path must start with /memories';
  const topic = path.relative(root, path.join(root, destination.slice(prefix.length)));
  if (hidden.has(topic)) return 'its topic was not shown to the model';
  const occupied = new Set([...hidden, ...fs.readdirSync(root)].map((name) => name.toLowerCase()));
  return unfilable(topic, occupied);
}

async function writeDestination(
  write: () => Promise<string>, problem: string | undefined, notes: string[], action: string, text?: string,
): Promise<string> {
  const note = (reason: string) => {
    const message = `${action} was refused: ${reason}.`;
    notes.push(text === undefined ? message : `${message}\nProposed text:\n${text}`);
    return message;
  };
  if (problem) throw new Error(note(problem));
  try {
    return await write();
  } catch (error) {
    if (!refusedFilename(error)) throw chained(action, error);
    throw chained(note(errorText(error)), error);
  }
}

function protectDestinations(
  tool: BetaLocalFilesystemMemoryTool, root: string, hidden: Set<string>, notes: string[],
): void {
  const rename = tool.rename.bind(tool);
  tool.rename = (command) => writeDestination(
    () => rename(command), destinationProblem(root, command.new_path, hidden), notes,
    `Memory rename from "${command.old_path}" to "${command.new_path}"`,
  );
  const create = tool.create.bind(tool);
  tool.create = (command) => writeDestination(
    () => create(command), destinationProblem(root, command.path, hidden), notes,
    `Memory create at "${command.path}"`, command.file_text,
  );
}

function stageDealFolders(root: string, deals: DealMemoryFolder[]): string[] {
  return deals.flatMap(({ id, memory }) => {
    const subfolder = path.join(root, id);
    fs.mkdirSync(subfolder);
    return writeTopics(subfolder, memory).notes.map((note) => `${id}: ${note}`);
  });
}

function memoryDirectoryChanges(root: string, start: ReturnType<typeof writeTopics>) {
  const end = readTopics(root, start.hidden);
  return { changes: changesBetween(start.filed, end.now), notes: [...start.notes, ...end.notes] };
}

export function memoryDirectoryFailure(error: unknown) {
  return error instanceof Error
    ? (error as Error & { agentMemory?: { memory: MemoryChange[]; memoryNotes?: string[] } }).agentMemory
    : undefined;
}

function withFailedMemory(error: unknown, root: string, start: ReturnType<typeof writeTopics>): unknown {
  try {
    const { changes, notes } = memoryDirectoryChanges(root, start);
    if (!changes.length && !notes.length) return error;
    return Object.assign(chained('The memory run ended before completion', error), {
      agentMemory: { memory: changes, ...(notes.length ? { memoryNotes: notes } : {}) },
    });
  } catch (readError) {
    noted(readError, 'reading acknowledged memory after a failed run');
    return error;
  }
}

/**
 * Stage topics for the SDK's memory tool and remove the directory afterwards (#1739). For a single deal, return
 * changed topics. The all-deals directory is a read-only snapshot and yields no changes.
 */
export async function withMemoryDirectory<T>(
  source: MemorySource,
  run: (tool: BetaLocalFilesystemMemoryTool, directory: string) => Promise<T>,
): Promise<{ result: T; changes: MemoryChange[]; notes: string[] }> {
  const directory = makeStagingFolder(os.tmpdir());
  try {
    const tool = await BetaLocalFilesystemMemoryTool.init(directory);
    const root = path.join(directory, 'memories');
    if (!Array.isArray(source)) {
      const notes = stageDealFolders(root, source.deals);
      return { result: await run(tool, directory), changes: [], notes };
    }
    const start = writeTopics(root, source);
    protectDestinations(tool, root, start.hidden, start.notes);
    let result: T;
    try {
      result = await run(tool, directory);
    } catch (error) {
      throw withFailedMemory(error, root, start);
    }
    return { result, ...memoryDirectoryChanges(root, start) };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
