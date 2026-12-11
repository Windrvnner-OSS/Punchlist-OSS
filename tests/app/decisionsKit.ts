import { Store } from '../../src/app/store';
import { CreateDeal, withProject } from '../../src/app/commands/deals';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { tableFrom, type Sheet } from '../../src/domain/sheets';
import type { SpreadsheetCodec } from '../../src/ports';
import { MemoryLocal } from '../adapters/local';
import { memRepo } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession, mockFirstPass, type MockOptions } from '../adapters/mocks';

let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 16, 0, 0, tick++)).toISOString() };
let seq = 0;
const ids = { next: (prefix: string) => `${prefix}_01HYYYYYYYYYYYYYYYV${String(seq++).padStart(7, '0')}` };

/** A log starting below A1 on the second sheet, with headings the app does not recognize. */
const ODD: Sheet[] = [
  { name: 'Cover', grid: [['Project Proseware'], ['Confidential']] },
  {
    name: 'Log',
    grid: [[], ['', 'Queries', 'for', 'the sponsor'], [], [], ['', 'Ref', 'Lender query', 'Sponsor reply'],
      ['', 'A1', 'Is the EPC wrap fixed price?', 'Yes']],
  },
];

/** The stand-in's CSV reader, and "odd.xlsx" read as LibreOffice would read it. */
const codec: SpreadsheetCodec = {
  ...csvCodec,
  async read(bytes, name, opts) {
    if (name !== 'odd.xlsx') return csvCodec.read(bytes, name, opts);
    const table = tableFrom(ODD, opts);
    return table
      ? { ok: true, value: table }
      : { ok: false, error: { kind: 'invalid', message: 'The file has no rows' } };
  },
};

export function make(local = new MemoryLocal(), ai: Record<string, unknown> = {}) {
  const opts: MockOptions = { latency: [0, 0] };
  const repo = memRepo(clock.now);
  const store = new Store({
    repo,
    ai: { ...mockAi(opts, repo), ...ai } as any,
    docs: mockDocuments(opts),
    fs: {},
    sheets: codec,
    session: mockSession(opts),
    local,
    clock,
    ids,
  });
  return { store, repo, opts, local };
}
export async function deal(m: ReturnType<typeof make>, name: string, firstPass = false) {
  if (m.store.get().boot.stage !== 'ready') await m.store.boot();
  await m.store.dispatch(CreateDeal, { name, folders: [] });
  const d = Object.values(m.store.get().deals).find((x) => x.name === withProject(name))!;
  if (firstPass) await mockFirstPass(m.repo, d.id, m.opts);
  await m.store.loadDeal(d.id);
  return d.id;
}

export const opId = (r: any) => r.value.opId as string;

export const responseCheckFailure = {
  ok: false as const,
  error: { kind: 'failed' as const, message: 'the service said no' },
};
