// @vitest-environment node
// The stand-in model of the data-room tests settles each item on its own agreement, and an item the room has no
// agreement for on Agreement 0, whatever order the call lists its documents in (#1577).
import { describe, it, expect } from 'vitest';
import { model } from './awayKit';
import { ID_ON_MARKERS } from '../../src/backend/documentData';

const DOC_D = `doc_${'d'.repeat(24)}`;
const DOC_0 = `doc_${'0'.repeat(24)}`;
const CHECK = `Check each of these checklist items against the documents. ${ID_ON_MARKERS}\n`;

/** the document a check call settles an item on, with Legal D's Agreement 111 listed before Agreement 0 */
async function citedFor(text: string): Promise<string> {
  const listing = `${DOC_D}: vdr/Legal D/Agreement 111.pdf (2 pages)\n${DOC_0}: vdr/Legal A/Agreement 0.pdf (2 pages)`;
  const item = `BEGIN DOCUMENT TEXT x1\n${text}\nEND DOCUMENT TEXT x1`;
  const prompt = `Documents:\n${listing}\n\n${CHECK}${item}\n\nGive each item one result. Add "where": a place.`;
  const reply = await model().script({ model: 'standard', prompt, files: [] });
  return JSON.parse(reply).items[0].where[0].doc;
}

describe('the data-room stand-in model', () => {
  it('settles an item the room has no agreement for on Agreement 0, not on the document listed first', async () => {
    expect(await citedFor('Agreement number 124 is signed and dated')).toBe(DOC_0);
  });

  it('settles an item on its own agreement when the call lists it', async () => {
    expect(await citedFor('Agreement number 111 is signed and dated')).toBe(DOC_D);
  });
});
