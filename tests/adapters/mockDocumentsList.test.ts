// The stand-in document service lists the documents it knows of for a deal (#1616): those a test or the demo places
// in folders with window.__places, each with its first place, then the files attached in the app, in the folder
// Attachments (#1678).
import { afterEach, describe, expect, it } from 'vitest';
import { ATTACHED_ROOM } from '../../src/backend/roomPath';
import { mockAttachedId, mockDocId, mockDocuments } from './mocks';

const docs = mockDocuments({ latency: [0, 0] });
const places = (given: Record<string, { folder: string; name: string }[]>) =>
  Object.assign(globalThis, { __places: given });

describe('the stand-in documents list', () => {
  afterEach(() => Reflect.deleteProperty(globalThis, '__places'));

  it('lists nothing when no document is placed', async () => {
    expect(await docs.list!('d1')).toEqual({ ok: true, value: [] });
  });

  it('lists each placed document once, in its first place', async () => {
    const folders = ['VDR/Legal', 'VDR/Financial', 'VDR/Insurance', 'VDR/Permits'];
    const expected = Array.from({ length: 2376 }, (_, index) => {
      const name = `Asset ${index + 1} diligence record.${index % 4 === 1 ? 'xlsx' : 'pdf'}`;
      return { docId: mockDocId('d1', name), name, folder: folders[index % folders.length] };
    });
    places(Object.fromEntries(expected.map(({ name, folder }, index) => [
      name,
      [{ name, folder }, ...(index % 7 === 0 || index === 2375 ? [{ name, folder: 'VDR/Archive' }] : [])],
    ])));
    expect(await docs.list!('d1')).toEqual({ ok: true, value: expected });
  });

  describe('files attached in the app', () => {
    const bytes = new TextEncoder().encode('budget');
    const attach = (dealId: string) => docs.attach!(dealId, { name: 'Budget.pdf', bytes });

    it('lists an attached file in the folder Attachments after the placed ones, for its own deal only', async () => {
      places({ 'A.pdf': [{ folder: 'VDR/Legal', name: 'A.pdf' }] });
      await attach('attach-deal');
      expect(await docs.list!('attach-deal')).toEqual({
        ok: true,
        value: [
          { docId: mockDocId('attach-deal', 'A.pdf'), name: 'A.pdf', folder: 'VDR/Legal' },
          { docId: mockAttachedId('attach-deal', 'Budget.pdf', bytes), name: 'Budget.pdf', folder: ATTACHED_ROOM },
        ],
      });
      const other = await docs.list!('other-deal');
      expect(other.ok && other.value.map((row) => row.name)).toEqual(['A.pdf']);
    });

    it('lists a file attached twice once', async () => {
      await attach('twice-deal');
      await attach('twice-deal');
      const listed = await docs.list!('twice-deal');
      expect(listed.ok && listed.value.map((row) => row.name)).toEqual(['Budget.pdf']);
    });
  });

  it('leaves out a document placed nowhere', async () => {
    places({ 'Gone.pdf': [], 'A.pdf': [{ folder: 'VDR/Legal', name: 'A.pdf' }] });
    const listed = await docs.list!('d1');
    expect(listed.ok && listed.value.map((row) => row.name)).toEqual(['A.pdf']);
  });
});
