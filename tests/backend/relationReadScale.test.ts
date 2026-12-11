// @vitest-environment node
import { expect, it } from 'vitest';
import { tokensOf } from '../../src/backend/limits';
import { ok } from '../../src/domain/result';
import { setup } from './aiKit';
import { deal, doc } from './reviewKit';

import { shownIn, subjectIn } from './relationReadFixture';

const none = { same: [], comparison: null, reason: 'Distinct documents.' };

function relationRoster() {
  return Array.from({ length: 2_000 }, (_, index) => {
    const name = `Evidence ${String(index).padStart(4, '0')}.pdf`;
    return doc(index + 1, name, {
      rel: `Section ${Math.floor(index / 20)}/${name}`,
      summary: `Record of delivery obligation ${index}`,
    });
  });
}

function rankedPeers(records: ReturnType<typeof relationRoster>) {
  const scores = new Map(records.slice(0, 11).map(({ docId }, index) => [docId, 1 - index / 20]));
  const bySummary = new Map(records.map(({ summary, docId }) => [summary, docId]));
  return {
    async scoreCandidatePairs() {
      throw new Error('Unexpected meaning pair scoring');
    },
    rank: async (_dealId: string, query: string, ids: string[]) => {
      const subject = bySummary.get(query);
      const ranked = new Map(scores);
      if (subject) ranked.set(subject, 1);
      return {
        result: ok(ranked),
        status: {
          serving: 'medium' as const, total: ids.length, indexed: ranked.size, unembedded: ids.length - ranked.size,
        },
      };
    },
    needs: async () => false,
    put: async () => {},
    cover: async () => {},
    endIngestion: async () => {},
    close: async () => {},
  };
}

it('batches relation reads for every document in a 2,000-document deal', async () => {
  const records = relationRoster();
  const recs = { d1: records };
  const output = 180;
  const batches = new Map<string, string[][]>();
  const fixture = setup((call) => {
    const id = subjectIn(call.prompt);
    const shown = shownIn(call.prompt);
    const parts = batches.get(id) ?? [];
    parts.push(shown);
    batches.set(id, parts);
    expect(tokensOf(JSON.stringify({ ...none, same: shown }))).toBeLessThan(output);
    return none;
  }, recs, { describes: true, relate: true, meaning: rankedPeers(records) });
  fixture.svc.outputLimit = () => output;
  await deal(fixture.repo);
  fixture.ai.describeSoon('d1', records.map(({ docId }) => docId));
  await fixture.ai.described('d1');

  expect(batches.size).toBe(2_000);
  for (const [index, record] of recs.d1.entries()) {
    const parts = batches.get(record.docId)!;
    expect(parts.length).toBeGreaterThan(1);
    const shown = parts.flat();
    expect(shown).not.toContain(record.docId);
    expect(new Set(shown).size).toBe(shown.length);
    const start = Math.floor(index / 20) * 20;
    const mates = records.slice(start, start + 20).filter(({ docId }) => docId !== record.docId);
    const nearest = records.slice(0, 11).filter(({ docId }) => docId !== record.docId).slice(0, 10);
    const expected = new Set([...nearest, ...mates].map(({ docId }) => docId));
    expect(new Set(shown)).toEqual(expected);
    expect(record.relations?.reason).toBe(parts.map(() => none.reason).join('\n'));
  }
}, 60_000);
