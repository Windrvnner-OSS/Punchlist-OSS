/** The stand-in model service and the deals the folder-read tests share. */
import { nodeAi, type AiDocs, type AiOptions } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { memRepo } from '../adapters/memRepo';
import type { DocRecord } from '../../src/backend/documents';
import type { Folder } from '../../src/backend/logRepository';
import { ATTACHED, attachedRoomFor } from '../../src/backend/roomPath';

export class Mem implements Folder {
  files = new Map<string, string>();
  list() {
    return [...this.files.keys()];
  }
  size(n: string) {
    return this.files.get(n)?.length ?? -1;
  }
  read(n: string) {
    return this.files.get(n) ?? null;
  }
  append(n: string, t: string) {
    this.files.set(n, (this.files.get(n) ?? '') + t);
  }
  write(n: string, t: string) {
    this.files.set(n, t);
  }
}
export type Call = {
  model: string;
  system?: string;
  prompt: string;
  files: { id: string; name: string; text: string }[];
};
let t = 0;
export const clock = () => new Date(Date.UTC(2026, 10, 16, 9, 0, 0, t++)).toISOString();
let n = 0;
export const doc = (rel: string, extra: Partial<DocRecord> = {}): DocRecord => ({
  docId: `doc_${String(++n).padStart(24, '0')}`,
  hash: 'h',
  name: rel.split('/').pop()!,
  folder: 'D:/Rooms/VDR',
  rel,
  size: 1,
  pages: 10,
  ...extra,
});

/** 400 permits (one of them the interconnection permit, which matters most), 300 other documents,
 * and a folder named like the permits one inside another */
export function room() {
  const permits = Array.from({ length: 399 }, (_v, i) =>
    doc(`07. Permits/Local/Permit ${String(i + 1).padStart(3, '0')}.pdf`, {
      summary: `Local permit number ${i + 1}.`,
    }),
  );
  const grid = doc('07. Permits/Interconnection permit.pdf', { summary: 'Interconnection permit, expiry 2031.' });
  const other = Array.from({ length: 300 }, (_v, i) =>
    doc(`03. Finance/Report ${i + 1}.pdf`, { summary: 'A finance report.' }),
  );
  return { all: [...other, ...permits, grid] };
}

export const isTurn = (c: Call) => !!c.system?.includes('You work in turns');
export const isPriority = (c: Call) => c.prompt.includes('In what order should they be read?');
export const isBatch = (c: Call) => c.prompt.includes('which is being read a batch at a time');
/** the ids a batch's listing gives its documents, in order (#1162) */
export const listed = (c: Call) =>
  [...c.prompt.matchAll(/^((?:\w+\/)?doc_[0-9a-f]{24}): (.*?)(?: \(\d+ pages\))?$/gm)].map((m) => ({
    tag: m[1],
    path: m[2],
  }));

/** A fixture whose data room does not change during the proof. */
export function fixedRoom(records: DocRecord[]): AiDocs {
  const room = attachedRoomFor(records);
  const byId = new Map(records.map((record, position) => [record.docId, { record, position }]));
  const file = ({ docId, name }: DocRecord) => ({ docId, name, read: () => new TextEncoder().encode(name) });
  return {
    attachedRoom: () => room,
    records: (dealId) => dealId === 'd1' ? records : [],
    wanted: async (dealId, ids) => {
      if (dealId !== 'd1') return [];
      const wanted = [...new Set(ids)].flatMap((id) => byId.get(id) ?? []);
      return wanted.sort((a, b) => a.position - b.position).map(({ record }) => file(record));
    },
  };
}

export function setup(
  recs: DocRecord[],
  turn: (c: Call, n: number) => unknown,
  more: Partial<AiOptions> & { reads?: (c: Call, n: number) => unknown; helps?: () => unknown; talks?: boolean } = {},
) {
  const turns: Call[] = [];
  const priorities: Call[] = [];
  const batches: Call[] = [];
  const others: Call[] = [];
  const nothing = () => ({ text: '', sources: [] });
  const { reads = nothing, helps = nothing, talks = false, ...options } = more;
  const svc = new StandInService(async (c) => {
    const call = c as Call;
    const r = isTurn(call)
      ? (turns.push(call), turn(call, turns.length))
      : call.system?.startsWith('Summarize the supplied research.')
        ? { summary: 'Earlier passages were reviewed.' }
      : isPriority(call)
        ? (priorities.push(call), { order: [] })
        : isBatch(call)
          ? (batches.push(call), reads(call, batches.length))
          : (others.push(call),
            call.prompt.includes('It cannot be read as written') ? 'still not JSON' : helps());
    const got = await r;
    return typeof got === 'string' ? got : JSON.stringify(got);
  });
  // a service that keeps no conversations, unless `talks`
  if (!talks) (svc as { converse?: unknown }).converse = undefined;
  // The folder-read tests do not simulate a changing remote store between batches.
  const keeper = new StoreKeeper(svc, new Mem(), { clock });
  const ai = nodeAi({
    service: svc,
    keeper,
    repo: memRepo(clock),
    clock,
    docs: {
      attachedRoom: (d) => attachedRoomFor(d === 'd1' ? recs : []),
      records: (d) => (d === 'd1' ? recs : []),
      wanted: async (_dealId, ids) => {
        const wanted = new Set(ids);
        return recs.filter(({ docId }) => wanted.has(docId))
          .map((record) => ({
            docId: record.docId, name: record.name, read: () => new TextEncoder().encode(record.name),
          }));
      },
    },
    width: 8,
    ...options,
  });
  return { ai, svc, turns, priorities, batches, others };
}
export const ask = (message: string) => ({ dealId: 'd1', message, history: [], model: 'standard' });

export const attached = () => doc('d1/office/doc_attached.pdf', { folder: ATTACHED, name: 'Side letter.pdf' });
