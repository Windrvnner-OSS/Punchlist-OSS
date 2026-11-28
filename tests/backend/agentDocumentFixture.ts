import { nodeAi } from '../../src/backend/ai';
import { StandInService, type ConverseInput } from '../../src/backend/service';
import { fromStoreName, StoreKeeper } from '../../src/backend/storeKeeper';
import { memRepo, Mem } from '../adapters/memRepo';
import { tooLong } from '../../src/backend/limits';
import type { DocRecord } from '../../src/backend/documents';

type Call = { model: string; system?: string; prompt: string; files: { name: string }[] };
let t = 0;
export const clock = () => new Date(Date.UTC(2026, 10, 26, 9, 0, 0, t++)).toISOString();
export const doc = (n: number, name: string): DocRecord =>
  ({ docId: `doc_${String(n).padStart(24, '0')}`, hash: 'h', name, folder: 'vdr', rel: name, size: 1, pages: 4 });
const isTurn = (c: Call) => !!c.system?.includes('You work in turns');
const isPick = (c: Call) => c.prompt.includes('Which of them should be read');
const isRead = (c: Call) => c.prompt.startsWith('Documents:\n');
export const answer = { text: 'ok', sources: [] };

export const NO_HELP = { text: '', sources: [] };

/** `refuseOver`: a read of more documents than this is refused as too long, as a service refuses one */
export function setupIn(
  room: DocRecord[],
  tools: Record<string, unknown>[],
  refuseOver = Infinity,
  help: Record<string, unknown> = NO_HELP,
  otherRooms: Record<string, DocRecord[]> = {},
  unavailable: string[] = [],
  toolCalls?: 'native',
  width = 8,
) {
  const turns: Call[] = [];
  const reads: Call[] = [];
  const picks: Call[] = [];
  const svc = new StandInService(async (c) => {
    const call = c as Call;
    if (isTurn(call)) {
      turns.push(call);
      return JSON.stringify(tools[turns.length - 1] ?? answer);
    }
    if (isPick(call)) picks.push(call);
    if (isRead(call) && names(call).length > refuseOver) throw tooLong('too long', 400);
    if (isRead(call)) reads.push(call);
    return JSON.stringify(help);
  });
  const requests: ConverseInput[] = [];
  const converse = svc.converse.bind(svc);
  svc.converse = async (input) => {
    requests.push(input);
    return converse(input);
  };
  if (!toolCalls) (svc as { converse?: unknown }).converse = undefined;
  const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
  const records = (dealId: string) => otherRooms[dealId] ?? room;
  const docs = {
    records,
    wanted: async (dealId: string, ids: string[]) => records(dealId)
      .filter((r) => ids.includes(r.docId) && !unavailable.includes(r.docId))
      .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
  };
  const ai = nodeAi({ service: svc, keeper, repo: memRepo(clock), clock, docs, width, library: [],
    retry: { sleep: async () => {} }, ...(toolCalls ? { toolCalls } : {}) });
  return { ai, svc, turns, reads, picks, requests };
}
/** the documents a read was given, in the order it lists them */
export const names = (c: Call) =>
  [...c.prompt.matchAll(/^(?:\w+\/)?doc_[0-9a-f]{24}: (?:.*\/)?(.+?\.pdf)/gm)].map((m) => m[1]);
export const ask = (message: string) => ({ dealId: 'd1', message, history: [], model: 'standard' });
export const attachments = (docs: DocRecord[]) => docs.map((rec) => ({ doc: rec.name, docId: rec.docId }));
export const retry = (rec: DocRecord, dealId = 'd1') => `retry/${dealId}/${rec.docId.slice(4)}`;
export const sentNames = (call: Call) => call.files.map((file) => fromStoreName(file.name)!.name).sort();
