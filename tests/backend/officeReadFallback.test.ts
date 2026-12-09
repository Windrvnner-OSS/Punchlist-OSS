import path from 'node:path';
import { expect, it } from 'vitest';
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
});
