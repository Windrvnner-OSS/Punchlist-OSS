// @vitest-environment node
/**
 * Built-in abbreviations and the short names a deal's own paths spell out are off by default: a search matches the
 * words the agent chose as they are. With `search.builtInSynonyms` on, an abbreviation also searches as its long form.
 */
import { describe, expect, it, vi } from 'vitest';
import { nodeAi } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { memRepo, Mem } from '../adapters/memRepo';
import type { DocRecord } from '../../src/backend/documents';

const mutable = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const search = { ...actual.control.search, get builtInSynonyms() { return mutable.on; } };
  return { ...actual, control: { ...actual.control, search } };
});

type Call = { model: string; system?: string; prompt: string };
let t = 0;
const clock = () => new Date(Date.UTC(2026, 10, 26, 9, 0, 0, t++)).toISOString();
const doc = (n: number, rel: string): DocRecord => ({
  docId: `doc_${String(n).padStart(24, '0')}`, hash: 'h', name: rel.split('/').pop()!, folder: 'vdr', rel, size: 1,
  pages: 4,
});
/** one path spells PPA out, so the deal learns it; the other names the long form only */
const ROOM = [
  doc(1, 'Offtake/Power Purchase Agreement (PPA).pdf'),
  doc(2, 'Offtake/Power Purchase Agreement Amendment.pdf'),
  doc(3, 'Permits/Building permit.pdf'),
];
const isTurn = (c: Call) => !!c.system?.includes('You work in turns');
const isRead = (c: Call) => c.prompt.startsWith('Documents:\n');
const readNames = (c: Call) =>
  [...c.prompt.matchAll(/^(?:\w+\/)?doc_[0-9a-f]{24}: (?:.*\/)?(.+?\.pdf)/gm)].map((m) => m[1]);
const searchFor = (query: string) => ({ tool: 'search', what: 'documents', query });

/** the documents the chat's search reads for the word "PPA", asked once of each room in turn by one app */
async function readFor(query: string, rooms: DocRecord[][]): Promise<string[]> {
  let room = rooms[0];
  const turns: Call[] = [];
  const reads: Call[] = [];
  const svc = new StandInService(async (c) => {
    const call = c as Call;
    if (isTurn(call)) {
      turns.push(call);
      return JSON.stringify(turns.length === 1 ? searchFor(query) : { text: 'ok', sources: [] });
    }
    if (isRead(call)) reads.push(call);
    return JSON.stringify({ text: '', sources: [] });
  });
  (svc as { converse?: unknown }).converse = undefined;
  const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
  const docs = {
    records: () => room,
    wanted: async (_d: string, ids: string[]) => room.filter((r) => ids.includes(r.docId))
      .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
  };
  const ai = nodeAi({ service: svc, keeper, repo: memRepo(clock), clock, docs, width: 8 });
  for (const next of rooms) {
    room = next;
    turns.length = 0;
    reads.length = 0;
    expect((await ai.answer({ dealId: 'd1', message: 'Hello', history: [], model: 'standard' })).ok).toBe(true);
  }
  return reads.flatMap(readNames).sort();
}

describe('built-in abbreviations and short names (search.builtInSynonyms)', () => {
  it('off: a search for PPA finds only the file that says PPA', async () => {
    mutable.on = false;
    expect(await readFor('PPA', [ROOM])).toEqual(['Power Purchase Agreement (PPA).pdf']);
  }, 60_000);

  it('on: PPA also finds the file that names it only in full', async () => {
    mutable.on = true;
    expect(await readFor('PPA', [ROOM])).toEqual([
      'Power Purchase Agreement (PPA).pdf', 'Power Purchase Agreement Amendment.pdf',
    ]);
  }, 60_000);

  it('on: a file renamed to spell an abbreviation out is learned from at once, its content unchanged', async () => {
    mutable.on = true;
    const csa = (n: number, name: string) => doc(n, `Supply/${name}.pdf`);
    const room = [csa(11, 'Custom Supply Arrangement (CSA)'), csa(12, 'Custom Supply Arrangement Amendment')];
    const before = [{ ...room[0], rel: 'Supply/Material.pdf' }, room[1]];
    expect(await readFor('CSA', [before, room])).toEqual([
      'Custom Supply Arrangement (CSA).pdf', 'Custom Supply Arrangement Amendment.pdf',
    ]);
  }, 60_000);
});
