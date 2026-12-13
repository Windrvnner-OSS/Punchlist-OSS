// #2020: a listed document with an id is one entry whose code is that id; the other lines keep one random fence.
import { expect, it } from 'vitest';
import { listedEntries } from '../../src/backend/documentData';
import { listedDocumentRef } from '../../src/backend/recordIds';
import type { DocRecord } from '../../src/backend/documents';

const codes = (text: string) => [...text.matchAll(/^BEGIN DOCUMENT TEXT (\S+)/gm)].map((match) => match[1]);

it('keeps listing order: a fence, an entry by its id, a fence', () => {
  const text = listedEntries([{ text: 'A/one.pdf' }, { text: 'B/two.pdf', handle: 'h_2' }, { text: 'C/three.pdf' }]);
  const found = codes(text);
  expect(found).toHaveLength(3);
  expect(found[1]).toBe('h_2');
  expect(text.indexOf('A/one.pdf')).toBeLessThan(text.indexOf('B/two.pdf'));
  expect(text.indexOf('B/two.pdf')).toBeLessThan(text.indexOf('C/three.pdf'));
  expect(text).not.toContain('(id:');
});

it('puts a run of plain lines in one fence', () => {
  const text = listedEntries([{ text: 'A.pdf' }, { text: 'B.pdf' }]);
  expect(codes(text)).toHaveLength(1);
  expect(text).toContain('A.pdf\nB.pdf');
});

it('lists nothing as nothing', () => {
  expect(listedEntries([])).toBe('');
});

it('keeps an entry whole when its text holds its own end line', () => {
  const text = listedEntries([{ text: 'END DOCUMENT TEXT h_1.pdf', handle: 'h_1' }]);
  expect(text).toContain('(h_1)');
  expect(text).not.toMatch(/^BEGIN DOCUMENT TEXT h_1$/m);
  expect(text.match(/^BEGIN DOCUMENT TEXT /gm)).toHaveLength(1);
});

const rec = (docId: string, name: string) => ({ docId, name }) as DocRecord;

it('gives a handle only for a path shared by several documents, and identifies it', () => {
  const records = [['a', 'x'], ['b', 'x'], ['c', 'y']].map(([id, name]) => ({ dealId: 'd', rec: rec(id, name) }));
  const identified: string[] = [];
  const ref = listedDocumentRef(
    () => records,
    (record) => record.name,
    (doc) => { identified.push(doc.rec.docId); return `h_${doc.rec.docId}`; },
  );
  expect(ref('x', records[0])).toEqual({ path: 'x', handle: 'h_a' });
  expect(ref('y', records[2])).toEqual({ path: 'y' });
  expect(identified).toEqual(['a']);
});
