import { documentJournal } from '../../src/backend/documentJournal';
import type { Folder } from '../../src/backend/folder';
import { wordIndex } from '../../src/backend/wordIndex';
import { Mem } from '../adapters/memRepo';

export function testWordIndex(shared: Folder) {
  const journal = documentJournal({
    shared, local: new Mem(), installId: 'test', clock: () => new Date().toISOString(),
  });
  return wordIndex(journal);
}
