// @vitest-environment node
// The converter is never handed a file whose zip declares more than limits.unzippedMB of contents: every way into
// LibreOffice (pages, tracked changes, sheets, text, Q&A log edits) refuses it first, so it is not unpacked anywhere.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { libreOfficeConverter } from '../../src/backend/convert';
import { UnzipTooLarge } from '../../src/backend/zipParts';
import { deflatedZip } from './zipFixture';

const setting = vi.hoisted(() => ({ megabytes: 1 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get unzippedMB() { return setting.megabytes; } };
  return { ...actual, control: { ...actual.control, limits } };
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'convert-guard-'));
const file = (name: string, megabytes: number) => {
  const at = path.join(dir, name);
  fs.writeFileSync(at, deflatedZip({ 'word/document.xml': Buffer.alloc(megabytes * 1024 * 1024, 'a') }));
  return at;
};
/** no LibreOffice behind it: a call that gets past the guard fails for that reason instead */
const converter = libreOfficeConverter({ soffice: path.join(dir, 'no-such-soffice'), profile: path.join(dir, 'lo') });

describe('LibreOffice is not given a package that unpacks past the limit', () => {
  const over = file('Over.docx', 2);
  const sheet = file('Over.xlsx', 2);

  it('to make pages', async () => {
    await expect(converter(over, dir, 'out.pdf')).rejects.toThrow(UnzipTooLarge);
  });
  it('to list tracked changes', async () => {
    await expect(converter.changes!(over)).rejects.toThrow(UnzipTooLarge);
  });
  it('to read the text', async () => {
    await expect(converter.text!(over)).rejects.toThrow(UnzipTooLarge);
  });
  it('to read the sheets', async () => {
    await expect(converter.sheets!(sheet)).rejects.toThrow(UnzipTooLarge);
  });
  it('to edit a Q&A log', async () => {
    await expect(converter.edit!(sheet, 'Log', [])).rejects.toThrow(UnzipTooLarge);
  });
  it('but a package within the limit goes on to LibreOffice', async () => {
    await expect(converter.sheets!(file('Fits.xlsx', 1))).rejects.not.toThrow(UnzipTooLarge);
  });
});
