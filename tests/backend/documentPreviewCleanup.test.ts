import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { previewPdf } from '../../src/backend/documentWorkFiles';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { processDeadlines } from '../setup/processDeadlines';

vi.setConfig(processDeadlines('testTimeout'));

it('keeps the converter error and records a simultaneous preview cleanup failure', async () => {
  const converterError = new Error('Converter refused the source: invalid Office package');
  const cleanupError = new Error('Preview staging folder is locked');
  const notes: ErrorNote[] = [];
  let staging: string | undefined;
  const cleanup = vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => { throw cleanupError; });
  installErrorNotes((note) => notes.push(note));
  try {
    const convert = Object.assign(async (source: string) => {
      staging = path.dirname(source);
      throw converterError;
    }, { id: 'test' });
    const result = previewPdf('source.docx', Buffer.from('package'), convert);
    await expect(result).rejects.toBe(converterError);
    expect(notes).toEqual([{ what: 'removing the document preview staging folder', text: cleanupError.message }]);
  } finally {
    installErrorNotes(undefined);
    cleanup.mockRestore();
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
  }
});
