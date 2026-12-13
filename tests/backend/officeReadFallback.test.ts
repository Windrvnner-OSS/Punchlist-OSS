import path from 'node:path';
import fs from 'node:fs';
import { libreOfficeConverter } from '../../src/backend/convert';
import * as profileTools from '../../src/backend/libreOfficeProfile';
import { errorText } from '../../src/domain/result';
import { expect, it, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { type ErrorNote, installErrorNotes } from '../../src/ports/errorNotes';
import { folder, pc, put, standInConverter, tmp, val } from './docsKit';
import { wordPart } from './fixtures/officeParts';
import { zipOf } from './fixtures/zipOf';

const paragraph = '<w:p><w:r><w:t>Partialonly</w:t></w:r></w:p>';

it.each([
  ['truncated XML', wordPart(paragraph).replace('</w:document>', ''), 'unclosed tag'],
  ['a raw control', wordPart(paragraph + '<w:p>\u000b</w:p>'), 'disallowed character'],
  ['an unbound prefix', wordPart(paragraph + '<bad:p/>'), 'unbound namespace prefix'],
  ['an unknown entity', wordPart(paragraph + '<w:p>&unknown;</w:p>'), 'undefined entity'],
  ['an unknown root namespace', '<document xmlns="urn:foreign"/>', 'Unknown Office namespace'],
])('converts a body with %s and logs the original diagnostic', async (_label, xml, diagnostic) => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  const name = 'Fallback.docx';
  put(vdr, name, zipOf({ 'word/document.xml': xml }));
  const { calls, convert } = standInConverter();
  const { docs } = pc(root, 'reader', undefined, { convert });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    val(await docs.index('d1', [folder(vdr)]));
    await docs.settled('d1');
    expect(calls).toEqual([name]);
    expect(docs.records('d1')[0]).toMatchObject({ pages: 3, via: 'stand-in' });
    expect(docs.records('d1')[0]?.words).toContain('converted');
    expect(docs.records('d1')[0]?.words).not.toContain('partialonly');
    expect(notes).toContainEqual({
      what: 'reading the text of an Office file',
      text: expect.stringContaining(diagnostic),
    });
  } finally {
    installErrorNotes(undefined);
  }
});

it('keeps a malformed comment unread without converting and logs the parser diagnostic', async () => {
  const root = tmp();
  const vdr = path.join(root, 'vdr');
  put(vdr, 'Comments.docx', zipOf({
    'word/document.xml': wordPart(paragraph),
    'word/comments.xml': wordPart('<w:comment>&unknown;</w:comment>', 'comments'),
  }));
  const { calls, convert } = standInConverter();
  const { docs } = pc(root, 'reader', undefined, { convert });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    val(await docs.index('d1', [folder(vdr)]));
    await docs.settled('d1');
    expect(calls).toEqual([]);
    expect(docs.records('d1')[0]?.words).toBeUndefined();
    expect(notes).toContainEqual({
      what: 'reading the text of an Office file',
      text: expect.stringContaining('undefined entity'),
    });
  } finally {
    installErrorNotes(undefined);
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

it('keeps both header access errors and cleanup diagnostics at the conversion boundary', async () => {
  const root = tmp();
  const input = path.join(root, 'Terms.docx');
  const soffice = path.join(root, 'absent-soffice');
  const convert = libreOfficeConverter({ soffice, profile: path.join(root, 'profile') });
  await expect.soft(convert(input, root, 'terms.pdf')).rejects.toMatchObject({
    cause: expect.objectContaining({ code: 'ENOENT', path: input }),
  });

  fs.writeFileSync(input, zipOf({ 'word/document.xml': wordPart(paragraph) }));
  const original = new Error('profile cleanup denied', { cause: new Error('process still held') });
  const cleanup = vi.spyOn(profileTools, 'endLeftovers').mockRejectedValueOnce(original);
  try {
    const result = convert(input, root, 'terms.pdf');
    await expect(result).rejects.toMatchObject({
      message: 'profile cleanup denied: process still held',
      cause: expect.objectContaining({ message: expect.stringContaining('absent-soffice') }),
    });
    await expect(result.catch(errorText)).resolves.toMatch(
      /profile cleanup denied: process still held.*absent-soffice/s,
    );
  } finally {
    cleanup.mockRestore();
  }
}, processTimeout);
