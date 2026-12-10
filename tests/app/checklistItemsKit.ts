// @vitest-environment node
import { LogRepository } from '../../src/backend/logRepository';
import { Mem as BaseMem } from '../adapters/memRepo';
import { Store } from '../../src/app/store';
import { fixedSession, mockAi, mockDocuments } from '../adapters/mocks';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import type { Layer } from '../../src/domain/checklist';
import { resultValue } from '../../src/domain/result';
import { carry } from './pcs';

/** The shared test folder, measuring size in bytes as the disk does. */
export class Mem extends BaseMem {
  override size(name: string) {
    const text = this.files.get(name);
    return text == null ? -1 : Buffer.byteLength(text);
  }
}
let nextId = 0;

export function pc(label: string, user: string, shared = new Mem()) {
  const local = new Mem();
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 10, 14, 9, 0, 0, 0) + (tick++) * 1000).toISOString();
  const repo = new LogRepository({
    shared, local, label, user: () => user, clock: now,
    newId: () => label.replace(/\W/g, '').toLowerCase(),
  });
  const options = { latency: [0, 0] as [number, number] };
  const store = new Store({
    repo, ai: mockAi(options), docs: mockDocuments(options), fs: {}, sheets: csvCodec,
    session: fixedSession({
      user: { name: user, initials: 'XX' }, lastSeen: now(), models: [{ id: 'm', name: 'M' }], defaultModel: 'm',
    }),
    local: new MemoryLocal(),
    clock: { now },
    ids: { next: (prefix) => `${prefix}_01HPRBFXXXXXXXXXXXT${String(nextId++).padStart(7, '0')}` },
  });
  return { repo, shared, local, store, label };
}

export type PC = ReturnType<typeof pc>;

export async function settle() {
  for (let attempt = 0; attempt < 8; attempt++) await new Promise((resolve) => setTimeout(resolve, 0));
}

export async function syncAll(...pcs: PC[]) {
  carry(...pcs.map(({ shared }) => shared));
  for (const pc of pcs) await pc.repo.sync();
  await settle();
}

export const list = (layer: Layer, name: string, items: string[]) => ({
  layer, name, items: items.map((text) => ({ text })), file: 'list.xlsx', fileDate: '',
});

export const itemsOf = (pc: PC, dealId: string) => Object.values(pc.store.get().items)
  .filter((item) => item.dealId === dealId).sort((left, right) => left.text.localeCompare(right.text));

type DealKinds = { product?: string; sector?: string; technology?: string };

export async function deal(pc: PC, name: string, kinds: DealKinds = {}) {
  const { opId } = resultValue(await pc.store.dispatch(CreateDeal, { name, folders: [], ...kinds }));
  await pc.store.settled(opId);
  const id = Object.values(pc.store.get().deals).find((record) => record.name === `Project ${name}`)!.id;
  await pc.store.loadDeal(id, { gaps: false });
  return id;
}
