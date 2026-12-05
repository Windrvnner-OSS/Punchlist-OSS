// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { hostedEntry } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { conversations } from './coverage/conversations';
import { dealRecords } from './coverage/dealRecords';
import { display } from './coverage/display';
import { files } from './coverage/files';
import { shell } from './coverage/shell';
import type { CoverageRow } from './coverage/types';

// The number of rows each area has; a row cannot be dropped or added without changing its count.
const AREAS: Record<string, { rows: CoverageRow[]; count: number }> = {
  conversations: { rows: conversations, count: 38 },
  dealRecords: { rows: dealRecords, count: 145 },
  display: { rows: display, count: 79 },
  files: { rows: files, count: 57 },
  shell: { rows: shell, count: 82 },
};
const all = Object.values(AREAS).flatMap(({ rows }) => rows);

const typedCoverageName = (spelling: string) =>
  TYPED_NAMES.find(({ name, aliases }) => name === spelling || aliases.includes(spelling));

test('each area holds the rows its count says', () => {
  for (const [area, { rows, count }] of Object.entries(AREAS)) expect(rows.length, area).toBe(count);
});

test('row ids are unique and start with their area', () => {
  expect(all.map(({ id }) => id).filter((id, index, ids) => ids.indexOf(id) !== index)).toEqual([]);
  for (const [area, { rows }] of Object.entries(AREAS)) {
    for (const { id } of rows) expect(id.startsWith(`${area}#`), id).toBe(true);
  }
});

test('every row says what it covers', () => {
  for (const { id, what } of all) expect(what.trim().length, id).toBeGreaterThan(8);
});

test('a public row names a public command; a later step names a planned one or says what a public one lacks', () => {
  for (const { id, command, step, ruling, gap } of all) {
    if (step === 'display') continue;
    if (!command) {
      expect(step, `${id}: a public row names its command`).not.toBe('public');
      expect(ruling?.trim(), `${id} has no command and no ruling`).toBeTruthy();
      continue;
    }
    const row = typedCoverageName(command);
    expect(row, `${id}: ${command} is not in the typed-name table`).toBeDefined();
    if (step === 'public') {
      expect(row!.planned, `${id}: ${command} is not public yet`).toBeUndefined();
      expect(gap, `${id}: a public row has no gap`).toBeUndefined();
    } else if (!row!.planned) {
      expect(gap?.trim(), `${id}: ${command} is public, so say what step ${step} adds`).toBeTruthy();
    }
  }
});

test('a display row keeps only window state, with the reason, and has no command', () => {
  for (const { id, command, step, reason } of all) {
    if (step !== 'display') continue;
    expect(command, id).toBeUndefined();
    expect(reason?.trim(), id).toBeTruthy();
  }
});

function testDeclaration(title: string): RegExp {
  const literal = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*(?:it|test)\\(\\s*(['"])${literal}\\1\\s*,`, 'm');
}

test('each linked behavior test and its public command’s hosted entries exist', () => {
  for (const { id, command, step, test: reference } of all) {
    if (reference === undefined) continue;
    expect(step, `${id}: only public rows link tests`).toBe('public');
    const [file, title, ...afterTitle] = reference.split(' > ');
    expect(Boolean(file && title) && afterTitle.length === 0, `${id}: expected file > name`).toBe(true);
    expect(existsSync(file), `${id}: test source not found: ${file}`).toBe(true);
    const source = readFileSync(file, 'utf8');
    expect(testDeclaration(title).test(source), `${id}: test not found: ${reference}`).toBe(true);

    const typed = command === undefined ? undefined : typedCoverageName(command);
    expect(typed, `${id}: ${command} is not in the typed-name table`).toBeDefined();
    for (const entry of typed!.entries) {
      expect(hostedEntry(entry), `${id}: hosted catalog entry not found: ${entry}`).toBeDefined();
    }
  }
});
