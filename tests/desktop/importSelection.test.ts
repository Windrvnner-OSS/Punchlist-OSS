// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { pickedImports } from '../../src/desktop/importSelection';
import { processTimeout } from './hostLifecycleHarness';

it('reads only paths selected in the window, once per selection', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-picked-'));
  try {
    const file = path.join(root, 'Lenders.csv');
    const bytes = new TextEncoder().encode('Question\nWho approves the assignment?');
    fs.writeFileSync(file, bytes);
    const picked = pickedImports();
    expect((await picked.read(file)).ok).toBe(false);
    picked.add(file);
    const otherWindow = pickedImports();
    expect((await otherWindow.read(file)).ok).toBe(false);
    const [first, repeated] = await Promise.all([picked.read(file), picked.read(file)]);
    expect(first).toEqual({ ok: true, value: { name: 'Lenders.csv', bytes } });
    expect(repeated.ok).toBe(false);
    picked.add(file);
    picked.clear();
    expect((await picked.read(file)).ok).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, processTimeout);
