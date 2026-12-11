// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import { resultValue } from '../../src/domain/result';
import {
  buildFixture, cleanFixture, fixture, fixtureConnector, processHost, processTimeout, seed,
  registerLifecycleHostCleanup,
} from './hostLifecycleHarness';

test('an edit made from an old read is refused through the socket, and the current read lands', async () => {
  const enabled = await buildFixture();
  try {
    const options = fixture();
    const { dealId, questionId } = await seed(options);
    const host = await processHost(options);
    const connect = await fixtureConnector(enabled);
    const outside = resultValue(await connect(options.install));
    try {
      const read = async () => {
        const got = resultValue(await outside.catalog.dispatch({
          name: 'GetQuestion', input: { deal: dealId, question: questionId },
        }));
        return (got as { data: { rev: number } }).data.rev;
      };
      const edit = (value: string, base: number) => outside.catalog.dispatch({
        name: 'EditQuestionField', input: { dealId, questionId, field: 'askedBy', value }, base,
      });
      const old = await read();
      expect(await edit('Lender A', old)).toMatchObject({ ok: true });
      expect(await edit('Lender B', old)).toMatchObject({ ok: false, error: { reason: 'changedElsewhere' } });
      expect(await edit('Lender B', await read())).toMatchObject({ ok: true });
    } finally {
      await outside.close();
      await host.close();
    }
  } finally {
    cleanFixture(enabled);
  }
}, processTimeout);

registerLifecycleHostCleanup();
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
