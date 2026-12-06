import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { conversations } from './coverage/conversations';
import { dealRecords } from './coverage/dealRecords';
import { display } from './coverage/display';
import { files } from './coverage/files';
import { session } from './coverage/session';
import type { CoverageRow } from './coverage/types';

// The number of rows each area has; a row cannot be dropped or added without changing its count.
const AREAS: Record<string, { rows: CoverageRow[]; count: number }> = {
  conversations: { rows: conversations, count: 27 },
  dealRecords: { rows: dealRecords, count: 106 },
  display: { rows: display, count: 68 },
  files: { rows: files, count: 50 },
  shell: { rows: session, count: 48 },
};
const all = Object.values(AREAS).flatMap(({ rows }) => rows);
const typed = (spelling: string) =>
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

test('each coverage row points to a typed command published by the host', () => {
  const hosted = new Set(describeCatalog().map(({ name }) => name));
  for (const { id, command } of all) {
    const row = typed(command);
    expect(row?.planned, `${id}: ${command} is not public`).toBeUndefined();
    expect(row, `${id}: ${command} is not in the typed-name table`).toBeDefined();
    for (const entry of row!.entries) expect(hosted.has(entry), `${id}: ${entry} is not hosted`).toBe(true);
  }
});

function testDeclaration(title: string): RegExp {
  const literal = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*(?:it|test)\\(\\s*(['"])${literal}\\1\\s*,`, 'm');
}

test('each linked behavior test names a test declared in its file', () => {
  for (const { id, test: reference } of all) {
    if (reference === undefined) continue;
    const [file, title, ...afterTitle] = reference.split(' > ');
    expect(Boolean(file && title) && afterTitle.length === 0, `${id}: expected file > name`).toBe(true);
    const source = readFileSync(file, 'utf8');
    expect(testDeclaration(title).test(source), `${id}: test not found: ${reference}`).toBe(true);
  }
});
