import { type documentJournal } from '../../src/backend/documentJournal';
import { familyRound, type familyViews } from '../../src/backend/familyRound';
import { candidatePairKey } from '../../src/backend/meaningSearch';

export function runFamilyRound(
  peer: ReturnType<typeof documentJournal>, deal: string, view: ReturnType<typeof familyViews>, calls: Calls,
) {
  return familyRound({
    read: () => peer.read(deal), append: (line) => peer.appendFamily(deal, line),
    claim: async (keys) => keys, release: async () => {}, stopped: () => false,
    score: async (scored) => {
      calls.score += scored.length;
      return { model: 'small', scores: new Map(scored.map((pair) => [candidatePairKey(pair), 0.95])) };
    },
    available: async (ids) => new Set(ids),
    sources: {
      text: async () => ({ text: 'A document with enough shared text for agreement', pages: null }),
      markup: async () => null,
    },
    model: async () => ({
      input: 100_000, output: 10_000, retry: { sleep: async () => {} },
      recordInvented: (handle) => { throw new Error(handle); },
      send: async (prompt: string) => {
        calls.model++;
        return { text: confirmPairs(prompt) };
      },
    }),
  }, view);
}

/** A model that confirms every two-document group it is shown. */
function confirmPairs(prompt: string): string {
  const components: { docs: { handle: string }[] }[] = JSON.parse(prompt.split('\nComponents:\n')[1]);
  const families = components.map(({ docs }) => docs.map(({ handle }) => handle)).filter((group) => group.length === 2);
  return JSON.stringify({ decisions: { families, comparisons: [] } });
}

type Calls = { score: number; model: number };
