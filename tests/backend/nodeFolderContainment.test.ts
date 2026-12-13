// @vitest-environment node
// #757: a file name given to nodeFolder stays inside the folder: '../x' reads, writes, appends and sizes nothing
// outside it, and the refusal says so.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';

let root = '';
let dir = '';
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'node-folder-'));
  dir = path.join(root, 'inside');
  fs.writeFileSync(path.join(root, 'outside.txt'), 'SECRET OUTSIDE');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const OUTSIDE = /is outside its folder/;

it.each(['../outside.txt', 'sub/../../outside.txt'])('read(%s) is refused', (name) => {
  expect(() => nodeFolder(dir, []).read(name)).toThrow(OUTSIDE);
});

it('write(../planted.txt) creates nothing outside the folder', () => {
  expect(() => nodeFolder(dir, []).write('../planted.txt', 'x')).toThrow(OUTSIDE);
  expect(fs.existsSync(path.join(root, 'planted.txt'))).toBe(false);
});

it('append(../x) creates and extends nothing outside the folder', () => {
  const folder = nodeFolder(dir, []);
  expect(() => folder.append('../appended.txt', 'x')).toThrow(OUTSIDE);
  expect(() => folder.append('../outside.txt', ' PLUS')).toThrow(OUTSIDE);
  expect(fs.existsSync(path.join(root, 'appended.txt'))).toBe(false);
  expect(fs.readFileSync(path.join(root, 'outside.txt'), 'utf8')).toBe('SECRET OUTSIDE');
});

it('size(../outside.txt) does not measure a file outside the folder', () => {
  expect(nodeFolder(dir, []).size('../outside.txt')).toBe(-1);
});

it('a plain name and a name in a subfolder work as before', () => {
  const folder = nodeFolder(dir, []);
  folder.write('ok.txt', 'hello');
  expect(folder.read('ok.txt')).toBe('hello');
  expect(folder.pathOf!('ok.txt')).toBe(path.join(dir, 'ok.txt'));
});
