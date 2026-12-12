// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { chained } from '../../src/domain/errors';
import { savedFolder, saveSharedFolder, settingsProblem } from '../../src/host/folderKeeper';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';

let localPath: string;
let settingsFile: string;
const notes: ErrorNote[] = [];

beforeEach(() => {
  localPath = mkdtempSync(path.join(os.tmpdir(), 'punchlist-settings-'));
  settingsFile = path.join(localPath, 'settings.json');
  notes.length = 0;
  installErrorNotes((note) => notes.push(note));
});

afterEach(() => {
  installErrorNotes(undefined);
  rmSync(localPath, { recursive: true, force: true });
});

function parseErrorMessage(text: string): string {
  try {
    JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return error.message;
    throw chained('Parsing the invalid settings fixture', error);
  }
  throw new Error('The invalid settings fixture parsed successfully');
}

it('does not report an error when there is no saved settings file', () => {
  expect(savedFolder(localPath)).toBeNull();
  expect(notes).toEqual([]);
});

it.each([
  '  /team/Punchlist  ',
  'C:\\Shared\\Punchlist ',
])('reads the saved folder path %j exactly as written', (folder) => {
  writeFileSync(settingsFile, JSON.stringify({ sharedFolder: folder }));
  expect(savedFolder(localPath)).toBe(folder);
  expect(notes).toEqual([]);
});

it.skipIf(process.platform === 'win32')('round-trips a shared folder path with a trailing space', () => {
  const folder = `${localPath}-shared `;
  saveSharedFolder(localPath, folder);
  expect(JSON.parse(readFileSync(settingsFile, 'utf8')).sharedFolder).toBe(folder);
  expect(savedFolder(localPath)).toBe(folder);
});

it.each([
  ['malformed JSON', '{"sharedFolder":'],
  ['BOM-prefixed JSON', '\uFEFF{"sharedFolder":"shared folder"}'],
])('reports the original parse error for %s without rewriting the file', (_label, text) => {
  const bytes = Buffer.from(text, 'utf8');
  writeFileSync(settingsFile, bytes);
  expect(savedFolder(localPath)).toBeNull();
  const message = parseErrorMessage(text);
  expect(settingsProblem(localPath)).toContain(message);
  expect(readFileSync(settingsFile)).toEqual(bytes);
  expect(notes).toEqual([{ what: 'reading the saved folder settings', text: message }]);
});
