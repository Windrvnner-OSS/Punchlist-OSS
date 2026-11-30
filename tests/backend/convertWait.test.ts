// @vitest-environment node
// Editing the control file's `timings.convertWait` changes how long one document conversion may take.
import { expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { libreOfficeConverter } from '../../src/backend/convert';

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const timings = { ...actual.control.timings, convertWait: 400 };
  return { ...actual, control: { ...actual.control, timings } };
});

it('stops a conversion that takes longer than timings.convertWait', async () => {
  if (process.platform === 'win32') return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convert-wait-'));
  const slow = path.join(dir, 'slow-office');
  fs.writeFileSync(slow, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  const convert = libreOfficeConverter({ soffice: slow, profile: path.join(dir, 'profile') });
  const doc = path.join(dir, 'Notes.docx');
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'Notes.docx'), doc);
  const started = Date.now();
  await expect(convert(doc, dir, 'Notes.pdf')).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(4000);
  fs.rmSync(dir, { recursive: true, force: true });
}, 10_000);
