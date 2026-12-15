// @vitest-environment node
import path from 'node:path';
import { afterEach, vi } from 'vitest';
import { composeBackend, type Backend } from '../../src/backend/compose';
import type { nodeDocuments } from '../../src/backend/documents';
import * as conversion from '../../src/backend/convert';
import { openMeaningIndex } from '../../src/backend/meaningIndex';
import type { MeaningEncoder } from '../../src/backend/meaningSearch';
import type { MeaningModel } from '../../src/domain/meaningSearch';
import { meaningModelSpec } from '../../src/backend/meaningModels';
import { MeaningShare } from '../../src/backend/meaningShare';
import { StandInService } from '../../src/backend/service';
import { folder, tmp, val } from './docsKit';

const searchControl = vi.hoisted(() => ({ enabled: true }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return {
    ...actual,
    control: {
      ...actual.control,
      search: { ...actual.control.search, get meaningSearch() { return searchControl.enabled; } },
    },
  };
});

export function enableMeaningSearch(enabled: boolean) { searchControl.enabled = enabled; }

export const dealId = 'acquisition';
export const backends: Backend[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const backend of backends.splice(0)) await backend.close();
});

export function setup(options: {
  convert?: conversion.Converter; root?: string; model?: MeaningModel; pc?: string; service?: StandInService;
  vectorShare?: string;
} = {}) {
  const root = options.root ?? tmp();
  const localPath = path.join(root, options.pc ?? 'local');
  const encode = vi.fn<MeaningEncoder['encode']>(async (model, _kind, texts) => {
    const { dimensions } = meaningModelSpec(model);
    const rows = new Float32Array(dimensions * texts.length);
    for (let offset = 0; offset < rows.length; offset += dimensions) rows[offset] = 1;
    return rows;
  });
  const dispose = vi.fn(async () => {});
  const model = options.model ?? 'small';
  const shared = options.vectorShare;
  const share = shared ? () => new MeaningShare(shared, model, '0123456789abcdef',
    meaningModelSpec(model).dimensions) : undefined;
  const meaning = openMeaningIndex({
    localPath, model, shared: share, encoder: { encode, dispose }, retry: { retries: 0 },
  });
  const backend = composeBackend({
    sharedPath: path.join(root, 'shared'), localPath, workPath: path.join(root, 'work'),
    label: 'PC', user: () => 'analyst', service: options.service ?? new StandInService(),
    convert: options.convert,
    meaning, settleMs: 0,
  });
  backends.push(backend);
  const docs = backend.docs as ReturnType<typeof nodeDocuments>;
  const room = path.join(root, 'room');
  const index = async () => {
    val(await backend.docs.index(dealId, [folder(room)]));
    await docs.settled(dealId);
  };
  const windows = () => encode.mock.calls.flatMap(([, kind, texts]) => kind === 'passage' ? texts : []);
  return { backend, docs, room, root, index, encode, dispose, meaning, windows };
}

export async function saveDeal(backend: Backend, rooms: string[]): Promise<void> {
  val(await backend.repo.transaction({
    writes: [{
      kind: 'deal', id: dealId, expectedRev: null,
      data: { id: dealId, name: 'Acquisition', folders: rooms.map(folder) },
    }],
  }));
}
