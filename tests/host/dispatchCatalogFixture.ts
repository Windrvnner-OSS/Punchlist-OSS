import { expect, vi } from 'vitest';
import type { Store } from '../../src/app/store';
import { composeBackend } from '../../src/backend/compose';
import type { nodeDocuments } from '../../src/backend/documents';
import { StandInService } from '../../src/backend/service';
import type { Repository } from '../../src/ports';
import { Deal, firstMember, type Operation } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import { startHost, type RunningHost } from '../../src/host/lifecycle';
import { hostServices, type StoreServices } from '../../src/host/runtime';
import { FA } from '../backend/docsKit';
import { documentDescription, unrelatedDocumentReply } from '../backend/documentReplies';
import { base, fixture, seed } from './hostLifecycleHarness';
import { seedPortfolio } from './hostLifecyclePortfolio';

export const actor = 'Catalog analyst';
export const id = (index: number) => `d_${String(index).padStart(26, '0')}`;
const at = new Date(base).toISOString();

export async function withCatalogHost<T>(
  work: (host: RunningHost, options: ReturnType<typeof fixture>, service: StandInService) => Promise<T>,
  prepare?: (options: ReturnType<typeof fixture>) => Promise<unknown>,
  services: (backend: ReturnType<typeof composeBackend>) => StoreServices = hostServices,
) {
  const options = fixture();
  const service = new StandInService(() => '', actor);
  const originalOptions = options.backendOptions.getMockImplementation()!;
  options.backendOptions.mockImplementation((folder) => ({ ...originalOptions(folder), service }));
  try {
    await prepare?.(options);
    const host = resultValue(await startHost({ ...options, storeServices: services }));
    try {
      return await work(host, options, service);
    } finally {
      await host.close();
    }
  } finally {
    options.clean();
  }
}

export async function seedHeaders(options: ReturnType<typeof fixture>, names: string[], onList: number) {
  const backend = composeBackend(options.backendOptions(options.folder));
  try {
    const deals = names.map((name, index) => Deal.parse({ id: id(index), name, rev: 0, createdAt: at, updatedAt: at }));
    const members = deals.slice(0, onList).map((deal) => firstMember(deal.id, actor, at));
    const writes = [
      ...deals.map((deal) => ({ kind: 'deal' as const, id: deal.id, data: deal, expectedRev: null })),
      ...members.map((member) => ({ kind: 'member' as const, id: member.id, data: member, expectedRev: null })),
    ];
    resultValue(await backend.repo.transaction({
      writes,
      index: { dealId: '_', add: writes.map(({ kind, id }) => ({ kind, id })) },
      audit: [],
    }));
  } finally {
    await backend.close();
  }
}

export async function noCatalogEffects(
  host: RunningHost,
  work: (store: Store) => Promise<void>,
  recordId?: string,
) {
  const { backend, store } = host.active()!;
  const repo = backend.repo;
  const snapshot = async () => ({
    journal: resultValue(await repo.list('op')),
    audit: resultValue(await repo.audit(recordId ?? id(0))),
    versions: recordId ? resultValue(await repo.get('question', recordId)) : undefined,
  });
  const before = await snapshot();
  const load = vi.spyOn(store, 'loadDeal');
  const transaction = vi.spyOn(repo, 'transaction');
  try {
    resultValue(await host.accept(async ({ store }) => {
      await work(store);
      return ok(undefined);
    }));
    expect(load).not.toHaveBeenCalled();
    // a check that expects record revisions and writes nothing is not an effect (#1739)
    const written = transaction.mock.calls.filter(([tx]) => tx.writes.length > 0);
    expect(written).toEqual([]);
    expect(await snapshot()).toEqual(before);
  } finally {
    load.mockRestore();
    transaction.mockRestore();
  }
}

export async function seedWithDocument(options: ReturnType<typeof fixture>) {
  const input = await seed(options);
  const backend = composeBackend(options.backendOptions(options.folder));
  try {
    const ref = resultValue(await backend.docs.attach(input.dealId, { name: 'Credit.pdf', bytes: FA }));
    // Cold catalog intake is tested on a deal whose initial lookup and document reads are already complete.
    const docs = backend.docs as ReturnType<typeof nodeDocuments>;
    docs.describe(input.dealId, ref.docId, documentDescription('This is Credit.pdf.'));
    docs.relate(input.dealId, ref.docId, unrelatedDocumentReply());
    const deal = resultValue(await backend.repo.get('deal', input.dealId))!;
    resultValue(await backend.repo.transaction({
      writes: [{
        kind: 'deal', id: deal.id, expectedRev: deal.rev,
        data: { ...Deal.parse(deal.envelope.data), keyInfoAt: deal.envelope.updatedAt },
      }],
    }));
    return { ...input, ref };
  } finally {
    await backend.close();
  }
}

export async function seedCatalogPortfolio(options: ReturnType<typeof fixture>) {
  const input = await seed(options);
  const peer = fixture();
  const office = composeBackend(options.backendOptions(options.folder));
  const home = composeBackend(peer.backendOptions(peer.folder));
  try {
    const { last, operation } =
      await seedPortfolio(office, home, options.folder, peer.folder, input.dealId, input.questionId, at);
    // The recovery operation would load the deal before catalog intake.
    resultValue(await office.repo.transaction({
      writes: [], deletes: [{ kind: 'op', id: operation.id, expectedRev: null }],
    }));
    return { dealId: input.dealId, questionId: last.id };
  } finally {
    await Promise.all([office.close(), home.close()]);
    peer.clean();
  }
}

export function beforeCommit(
  repo: Repository, command: string, inject: (write: Repository['transaction']) => Promise<void>,
) {
  const transact = repo.transaction.bind(repo);
  return vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
    const settling = tx.writes.some(({ kind, data }) => {
      const operation = data as Operation | undefined;
      return kind === 'op' && operation?.command === command && operation.state === 'succeeded';
    });
    if (settling) await inject(transact);
    return transact(tx);
  });
}
