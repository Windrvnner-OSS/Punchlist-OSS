import { checkAgent, type CheckQuestion } from '../../src/backend/agentCheckLoop';
import { treeKit } from '../../src/backend/agentTreeKit';
import type { AgentKit, Ask } from '../../src/backend/agentKit';
import type { DocRecord } from '../../src/backend/documents';

export const ITEM = `i_${'a'.repeat(24)}`;
export const ITEM_2 = `i_${'b'.repeat(24)}`;
export const rec = (n: number, rel: string, summary?: string): DocRecord => ({
  docId: `doc_${String(n).padStart(24, '0')}`, hash: 'h', name: rel.split('/').pop()!, folder: 'D:/Room', rel,
  size: 1, pages: 3, ...(summary ? { summary } : {}),
});
export const RECORDS = [
  rec(1, 'Finance/Credit Agreement.pdf', 'Senior facility, lock-up ratio 1.25x'),
  rec(2, 'Finance/Facilities/Fee Letter.pdf', 'Arrangement fees'),
  rec(3, 'Finance/Facilities/Hedging/ISDA.pdf'),
  rec(4, 'Permits/Permit.pdf', 'Grid connection permit'),
];

type Reply = Record<string, unknown> | null;
type Seen = { prompts: string[]; asks: Ask[] };

/** a kit over RECORDS whose model says what `say` makes of each turn; `shut` are folders closed to the person */
export function kitWith(say: (n: number, seen: Seen) => Reply, extra: Partial<AgentKit> = {}) {
  const seen: Seen = { prompts: [], asks: [] };
  const where = (r: DocRecord) => r.rel;
  const tree = () => treeKit({
    dealId: 'd1',
    records: RECORDS,
    shut: new Map([[RECORDS[3].docId, 'Permits']]),
    clean: new Map(),
    where,
    rank: (not, q) => RECORDS.filter((r) => !not.has(r.docId) && r.rel.toLowerCase().includes(q.toLowerCase())),
  });
  const kit = {
    models: async () => ({ fast: 'fast' }),
    askJson: async (ask: Ask) => {
      seen.prompts.push(ask.prompt);
      seen.asks.push(ask);
      return say(seen.prompts.length, seen);
    },
    records: () => RECORDS,
    where,
    tree,
    send: async (sent: { rec: DocRecord }[]) => ({
      files: sent.map((s) => s.rec.docId), listing: sent.map((s) => s.rec.rel).join('\n'), got: sent,
    }),
    fit: async (_text: string, cited: { doc?: unknown; page?: unknown; quote?: unknown }[] | undefined,
      sent: { dealId: string; rec: DocRecord }[]) => ({
      text: '',
      sources: (cited ?? []).flatMap((c) => sent.filter((s) => s.rec.docId === c.doc).map((s) => ({
        dealId: s.dealId, docId: s.rec.docId, doc: s.rec.rel, loc: `p. ${c.page}`, quote: String(c.quote ?? ''),
      }))),
    }),
    rules: 'Rules.',
    now: () => 0,
    ...extra,
  } as unknown as AgentKit;
  return { kit, seen };
}

export const question = (extra: Partial<CheckQuestion> = {}): CheckQuestion => ({
  deals: ['d1'], withDeal: false, model: 'standard', message: `Items:\n${ITEM}: Credit agreement`, about: '',
  history: '', must: {}, items: [ITEM, ITEM_2], ...extra,
});
export const agent = (kit: AgentKit, turns = 6) => checkAgent(kit, { turns, width: 2, searchPage: 25 });
export const folder = (path?: string, page?: number) => ({ tool: 'open_folder', folder: path, page });
export const find = (query: string, page?: number) => ({ tool: 'find', query, page });
export const answerOf = (...items: Record<string, unknown>[]) => ({ items });
/** what the tool handed back in turn `n`'s prompt: turn 2 holds turn 1's result */
export const resultOf = (seen: Seen, n: number) => seen.prompts[n - 1];
