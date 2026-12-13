import { expect, it } from 'vitest';
import { fnv1a } from '../../src/domain/fnv1a';
import { contentMark, fingerprint } from '../../src/domain/versions';

/** #2275: the version fingerprint, the content mark and the word hash share one FNV-1a, and their outputs are kept */
it('hashes the standard FNV-1a vectors', () => {
  expect(fnv1a('')).toBe(0x811c9dc5);
  expect(fnv1a('a')).toBe(0xe40c292c);
  expect(fnv1a('foobar')).toBe(0xbf9cf968);
});

it('keeps the fingerprint and the content mark that were already written', () => {
  const version = { kind: 'question', id: 'q1', at: 't', actor: 'a', snapshot: { text: 'Hello' } };
  expect(fingerprint(version)).toBe('26.1rv367w');
  expect(fingerprint(null)).toBe('2.nf0rvp');
  expect(contentMark({ text: 'Hello', provenance: { at: 'x', by: 'y' } })).toBe('141obttvx');
  expect(contentMark('café ünï')).toBe('a1crwkj3');
});
