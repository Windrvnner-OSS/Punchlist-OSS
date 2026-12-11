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

it.skipIf(process.platform === 'win32')('preserves the startup error when stale profile removal fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convert-error-'));
  const broken = path.join(dir, 'broken-office');
  const profile = path.join(dir, 'profile');
  const stale = `${profile}-${process.pid}-1`;
  const busy = Object.assign(new Error('EBUSY: stale settings folder is locked'), { code: 'EBUSY' });
  const rm = fs.rmSync;
  const removal = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    if (target === stale) throw busy;
    return rm(target, options);
  });
  try {
    fs.mkdirSync(stale);
    fs.writeFileSync(broken, '#!/bin/sh\necho "javaldx failed: no usable profile" >&2\nexit 3\n', { mode: 0o755 });
    const convert = libreOfficeConverter({ soffice: broken, profile });
    const doc = path.join(dir, 'Notes.docx');
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'Notes.docx'), doc);
    const failed = await convert(doc, dir, 'Notes.pdf').catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    const { message, cause } = failed as Error;
    expect(message).toBe('LibreOffice did not start');
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toMatch(/exit 3: javaldx failed: no usable profile/);
    expect(removal.mock.calls.some(([target]) => target === stale)).toBe(true);
    expect(fs.existsSync(stale)).toBe(true);
  } finally {
    removal.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);
