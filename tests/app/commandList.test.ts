// @vitest-environment node
// COMMANDS in src/app/commands/all.ts is the one list of commands, and the Store owns the undo lookup.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../../src/app/store';
import { COMMANDS } from '../../src/app/commands/all';
import { Undo } from '../../src/app/commands/undo';
import { memRepo } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { MemoryLocal } from '../../src/adapters/local';

const root = path.resolve(__dirname, '../..');
const commandsDir = path.join(root, 'src/app/commands');
const listFile = path.join(commandsDir, 'all.ts');
const thisFile = path.join(root, 'tests/app/commandList.test.ts');
const commandNames = new Set(COMMANDS.map((command) => command.name));

const looksLikeCommand = (value: any) =>
  !!value && typeof value.name === 'string' && !!value.input && typeof value.plan === 'function';

async function exportedCommands() {
  const files = sourceFiles(commandsDir).filter((f) => f !== listFile);
  const found: { file: string; name: string }[] = [];
  for (const file of files) {
    const module = await import(file);
    for (const value of Object.values(module)) {
      if (looksLikeCommand(value)) found.push({ file: path.relative(commandsDir, file), name: (value as { name: string }).name });
    }
  }
  return found;
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
  }
  return files;
}

/** What a file does that only the one list may: a registry write, or a hand-written list of five or more commands. */
function offencesIn(file: string): string[] {
  const registrySet = 'registry' + '.set(';
  const text = fs.readFileSync(file, 'utf8');
  const offences = text.includes(registrySet) ? [`${file}: ${registrySet}`] : [];
  for (const match of text.matchAll(/\[(\s*[A-Z][A-Za-z]+,){5,}/g)) {
    const names = match[0].match(/[A-Z][A-Za-z]+/g) ?? [];
    if (names.length >= 5 && names.every((name) => commandNames.has(name))) offences.push(`${file}: a list`);
  }
  return offences;
}

function newStore() {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(() => new Date().toISOString());
  const clock = { now: () => new Date().toISOString() };
  const ids = { next: (prefix: string) => `${prefix}_01HZZZZZZZZZZZZZZZZ0000001` };
  const fsPort = { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) };
  const services = {
    repo, ai: mockAi(opts, repo), docs: mockDocuments(opts), fs: fsPort, sheets: csvCodec,
    session: mockSession(opts), local: new MemoryLocal(), clock, ids,
  };
  return new Store(services as any);
}

describe('the one list of commands', () => {
  it('holds every command the command files export, and no name twice', async () => {
    const missing = (await exportedCommands())
      .filter((found) => found.name !== Undo.name && !commandNames.has(found.name))
      .map((found) => `${found.file}: ${found.name}`);
    expect(missing).toEqual([]);
    expect(COMMANDS.length).toBe(commandNames.size);
  });

  it('leaves Undo out of the list because the Store adds it', () => {
    expect(commandNames.has(Undo.name)).toBe(false);
    expect(newStore().commandNamed('Undo')).toBe(Undo);
  });

  it('gives a new Store every command by default', () => {
    const store = newStore();
    for (const command of COMMANDS) expect(store.commandNamed(command.name)).toBe(command);
  });

  it('is the only place a command list or a registry is written', () => {
    const files = [...sourceFiles(path.join(root, 'src')), ...sourceFiles(path.join(root, 'tests'))];
    const offenders = files.filter((file) => file !== listFile && file !== thisFile).flatMap(offencesIn);
    expect(offenders).toEqual([]);
  });
});
