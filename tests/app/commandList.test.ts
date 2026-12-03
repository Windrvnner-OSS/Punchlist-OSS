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
      if (!looksLikeCommand(value)) continue;
      found.push({ file: path.relative(commandsDir, file), name: (value as { name: string }).name });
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

const knownNames = new Set([...commandNames, Undo.name]);

/** A bracketed list whose every element is the name of a command, from one element up. */
const isCommandList = (inside: string) => {
  const elements = inside.split(',').map((element) => element.trim()).filter(Boolean);
  return elements.length > 0 && elements.every((element) => knownNames.has(element));
};

/** What source text does that only the one list may: write a registry, or spell out a list of commands. */
function offencesIn(text: string, file: string): string[] {
  const offences: string[] = [];
  const registersByName = /\.set\(\s*(\w+)\.name\s*,\s*(?:\1\b(?!\.)|\{\s*\.\.\.\1\b)/.test(text);
  if (registersByName) offences.push(`${file}: fills a lookup by command name`);
  for (const match of text.matchAll(/\[([^[\]]*)\]/g)) {
    if (isCommandList(match[1])) offences.push(`${file}: a list of commands, ${match[0].slice(0, 60)}`);
  }
  return offences;
}

function newStore() {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(() => new Date().toISOString());
  const clock = { now: () => new Date().toISOString() };
  const ids = { next: (prefix: string) => `${prefix}_01HZZZZZZZZZZZZZZZZ0000001` };
  const save = async () => ({ ok: true as const, value: 'saved' as const });
  const fsPort = { pickFolders: null, pathFor: null, save };
  const services = {
    repo, ai: mockAi(opts, repo), docs: mockDocuments(opts), fs: fsPort, sheets: csvCodec,
    session: mockSession(opts), local: new MemoryLocal(), clock, ids,
  };
  return new Store(services as any);
}

describe('the one list of commands', () => {
  it('holds every command the command files export, and no name twice', async () => {
    const found = await exportedCommands();
    expect(found.length).toBeGreaterThanOrEqual(COMMANDS.length);
    const missing = found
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
    const where = ['src', 'tests'];
    const files = where.flatMap((dir) => sourceFiles(path.join(root, dir)));
    const allowed = [listFile, thisFile];
    const offenders = files
      .filter((file) => !allowed.includes(file))
      .flatMap((file) => offencesIn(fs.readFileSync(file, 'utf8'), file));
    expect(offenders).toEqual([]);
  });
});

describe('the check for a second command list', () => {
  const flagged = (source: string) => offencesIn(source, 'sample.ts').length > 0;

  it.each([
    ['five commands in a list', '[CreateDeal, EditDeal, DeleteDeal, CreateQuestion, SetResponse]'],
    ['a short list with Undo', '[CreateDeal, CreateQuestion, Undo]'],
    ['a single command passed on', 'recoveryApp(x, [EditDeal])'],
    ['a lookup filled by name', 'lookup.set(c.name, c)'],
    ['a lookup filled with copies by name', 'lookup.set(c.name, { ...c })'],
    [
      'seven commands given to a Store',
      'new Store(services, [CreateDeal, EditDeal, DeleteDeal, CreateQuestion, SetResponse, Undo, ImportQuestions])',
    ],
  ])('flags %s', (_what, source) => {
    expect(flagged(source)).toBe(true);
  });

  it.each([
    ['a Store on the default list', 'new Store(services)'],
    ['the list spread into another', 'new Store(services, [...COMMANDS, Extra])'],
    ['an empty list', 'new Store(services, [])'],
  ])('lets through %s', (_what, source) => {
    expect(flagged(source)).toBe(false);
  });
});
