import { expect, test, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { Operation } from '../../src/domain/model';
import { fail, resultValue } from '../../src/domain/result';
import { withCatalogHost } from '../host/dispatchCatalogFixture';
import { processTimeout, seed } from '../host/hostLifecycleHarness';
import { preview } from './recordCatalogFixture';

const typedName = { kind: 'typeName', name: 'Project Journal fixture' } as const;
const approve = { kind: 'approve' } as const;

test.each(['typeName', 'approve'] as const)(
  'hosted deal deletion starts over after a repository failure at %s',
  async (stage) => {
    let seeded: Awaited<ReturnType<typeof seed>>;
    await withCatalogHost(async (host) => {
      const { dealId, questionId } = seeded;
      const { store, backend: { repo }, retired } = host.active()!;
      const session = createCatalogSession(store, retired);
      const request = { name: 'DeleteDeal', input: { dealId } };
      const original = resultValue(await repo.get('question', questionId));
      expect(original?.envelope.data).toMatchObject({ text: 'Original' });
      const final = async (receipt: string) => {
        const result = resultValue(await session.confirm(receipt, typedName));
        if (result.kind !== 'confirmation') throw new Error('Expected a final confirmation');
        expect(result.stage).toBe('deleteFinal');
        return result.receipt;
      };
      try {
        const first = await preview(session, request);
        expect(first.stage).toBe('typeDealName');
        const consumed = stage === 'approve' ? await final(first.receipt) : first.receipt;
        const answer = stage === 'approve' ? approve : typedName;
        const error = { kind: 'unreachable', message: 'The deal folder could not be reached' } as const;
        const checkLocalSeen = vi.spyOn(repo, 'checkLocalSeen').mockResolvedValueOnce(fail(error));
        try {
          expect(await session.confirm(consumed, answer)).toEqual(fail(error));
        } finally {
          checkLocalSeen.mockRestore();
        }
        expect(await session.confirm(consumed, answer)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
        expect(resultValue(await repo.get('deal', dealId))).not.toBeNull();
        expect(resultValue(await repo.get('question', questionId))).toEqual(original);

        const restarted = await preview(session, request);
        expect(restarted.stage).toBe('typeDealName');
        expect(restarted.receipt).not.toBe(consumed);
        expect(await session.confirm(restarted.receipt, approve)).toMatchObject({
          ok: false, error: { kind: 'invalid' },
        });
        const last = await final(restarted.receipt);
        expect(await session.confirm(last, approve)).toMatchObject({ ok: true, value: { kind: 'command' } });
        expect(await session.confirm(last, approve)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
        expect(resultValue(await repo.get('deal', dealId))).toBeNull();
        expect(resultValue(await repo.get('question', questionId))).toBeNull();
        const deletions = resultValue(await repo.list('op'))
          .map(({ envelope }) => Operation.parse(envelope.data))
          .filter(({ command }) => command === 'DeleteDeal');
        expect(deletions).toMatchObject([{ command: 'DeleteDeal', state: 'succeeded' }]);
      } finally {
        session.dispose();
      }
    }, async (options) => { seeded = await seed(options); });
  },
  processTimeout,
);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
