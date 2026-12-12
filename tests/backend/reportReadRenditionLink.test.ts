// @vitest-environment node
// #2098 A finding the report's own document raised keeps the evidence a later read cites for it, also when the
// version has another rendition; only a finding raised in another rendition needs a shared confirmed quote.
import { expect, it } from 'vitest';
import type { Source } from '../../src/domain/model';
import { ReportRead } from '../../src/backend/reportRead';
import type { Known, SentDoc } from '../../src/backend/reportTypes';
import { kit, room } from './reportsFixtures';

const sent: SentDoc = { files: [], listing: '', sent: [], listedHandles: [] };
const quoted = (quote: string) => ({ quote, quoteConfirmed: true }) as unknown as Source;

function readOf(rendition: string) {
  const [first, second] = room();
  const { k } = kit([first, second]);
  const versions = [{ id: first.docId, renditions: [first.docId, second.docId], completeness: 'complete' as const }];
  const family = { text: '', selected: null, handles: [], versions };
  const read = new ReportRead({ ...k, family: () => family }, rendition === first.docId ? first : second, sent, []);
  return { read, first, second };
}

const finding = (report: string): Known => ({
  id: 'f_1', title: 'Lease parcels unrecorded', report, evidence: { body: [], sources: [quoted('first passage')] },
});

it('links a finding the same document raised, citing a different passage', () => {
  const { read, first } = readOf(room()[0].docId);
  expect(read['acceptFindingLink'](finding(first.docId), [quoted('another passage')])).toBe(true);
  expect(read.unplaced).toBe(0);
});

it('still needs a shared quote to link a finding another rendition raised', () => {
  const { read, second } = readOf(room()[0].docId);
  expect(read['acceptFindingLink'](finding(second.docId), [quoted('another passage')])).toBe(false);
  expect(read.unplaced).toBe(1);
});
