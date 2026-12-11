import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { useOwnTempFolder } from '../../src/host/ownTemp';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
const roots: string[] = [];
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}, processTimeout);

describe('the program\'s own temporary folder', () => {
  it('is made, private to its owner, and is what the system temp folder then is', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'own-temp-'));
    roots.push(root);
    const folder = path.join(root, 'work', 'temp');
    useOwnTempFolder(folder);
    expect(os.tmpdir()).toBe(folder);
    expect(fs.statSync(folder).isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
  });

  it('is what a program started later is told too', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'own-temp-'));
    roots.push(root);
    const folder = path.join(root, 'temp');
    useOwnTempFolder(folder);
    expect([process.env.TMPDIR, process.env.TMP, process.env.TEMP]).toContain(folder);
  });
});
