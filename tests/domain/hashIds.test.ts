import { expect, it } from 'vitest';
import { findingIdFor } from '../../src/backend/rounds';
import { itemId, listId } from '../../src/domain/checklist';
import { derivedId } from '../../src/domain/derivedId';
import { docIdFor } from '../../src/domain/documentId';
import { sha256 } from '../../src/domain/sha256';

it('keeps the existing checklist and document ID bytes', () => {
  expect(itemId('d_demo', 'Café 😃')).toBe('i_f90719e1a5408fc25c532f58');
  expect(listId('broad', 'Unused name')).toBe('l_1ef9cbbeab23a34f74076a4f');
  expect(docIdFor(sha256('abc'))).toBe('doc_ba7816bf8f01cfea414140de');
});

it('keeps the general and round-specific Crockford encodings distinct', () => {
  expect(derivedId('f', ['a', 'b', 'c'])).toBe('f_HEPXW467C3MVE0PYZD5NW8JXWY');
  expect(findingIdFor('a', 'b', 'c')).toBe('f_4EPXW467C3MVE0PYZD5NW8JXWY');
});
