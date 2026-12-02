// The stand-in document service lists the documents it knows of for a deal (#1616): those a test or the demo places
// in folders with window.__places, each with its first place, and nothing else.
import { afterEach, describe, expect, it } from 'vitest';
import { mockDocId, mockDocuments } from '../../src/adapters/mocks';

const docs = mockDocuments({ latency: [0, 0] });
const places = (given: Record<string, { folder: string; name: string }[]>) =>
  Object.assign(globalThis, { __places: given });

describe('the stand-in documents list', () => {
  afterEach(() => Reflect.deleteProperty(globalThis, '__places'));

  it('lists nothing when no document is placed', async () => {
    expect(await docs.list!('d1')).toEqual({ ok: true, value: [] });
  });

  it('lists each placed document once, in its first place', async () => {
    places({
      'A.pdf': [{ folder: 'VDR/Legal', name: 'A.pdf' }, { folder: 'VDR/Copy', name: 'A.pdf' }],
      'B.xlsx': [{ folder: 'VDR/Finance', name: 'B.xlsx' }],
    });
    expect(await docs.list!('d1')).toEqual({
      ok: true,
      value: [
        { docId: mockDocId('d1', 'A.pdf'), name: 'A.pdf', folder: 'VDR/Legal' },
        { docId: mockDocId('d1', 'B.xlsx'), name: 'B.xlsx', folder: 'VDR/Finance' },
      ],
    });
  });

  it('leaves out a document placed nowhere', async () => {
    places({ 'Gone.pdf': [], 'A.pdf': [{ folder: 'VDR/Legal', name: 'A.pdf' }] });
    const listed = await docs.list!('d1');
    expect(listed.ok && listed.value.map((row) => row.name)).toEqual(['A.pdf']);
  });
});
