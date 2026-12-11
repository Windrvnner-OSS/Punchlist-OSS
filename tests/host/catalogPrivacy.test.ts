// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import type { CatalogRequest } from '../../src/app/dispatchCatalog';
import { resultValue } from '../../src/domain/result';
import {
  buildFixture, cleanFixture, fixture, fixtureConnector, processHost, processTimeout, seed,
  registerLifecycleHostCleanup,
} from './hostLifecycleHarness';

test('the public catalog refuses private requests and request fields', async () => {
  const enabled = await buildFixture();
  try {
    const options = fixture();
    const { dealId, questionId } = await seed(options);
    const host = await processHost(options);
    const connect = await fixtureConnector(enabled);
    const outside = resultValue(await connect(options.install));
    try {
      const target = { dealId, questionId };
      const privateNames = [
        { name: 'PatchPreferences', input: target },
        { name: 'RequestKeyInformation', input: { dealId } },
        { name: 'ApplyKeyInformation', input: { dealId } },
        { name: 'ApplyItemResolution', input: { dealId } },
      ];
      const rejectedShapes = [
        { name: 'UseAsResponse', input: { ...target, text: 'Answer', sources: [], over: '' },
          base: { conversation: 'deal', answerId: 'answer', linkedFinding: null } },
        { name: 'AcceptDraft', input: { ...target }, base: {} },
        { name: 'CloseSettledQuestions', input: { dealId, questionIds: [questionId] }, base: 'bulk' },
        { name: 'CreateQuestion', input: { dealId, text: 'Question', source: 'answerCard' } },
        { name: 'CreateFinding', input: { dealId, title: 'Finding', workstream: 'Legal', source: 'answerCard' } },
        { name: 'RequestQuestionDraft', input: { ...target, unexpected: true } },
        { name: 'AttachDocumentToFinding', input: { dealId, findingId: questionId, doc: 'Report', docId: 'report' },
          base: {} },
      ];
      for (const request of privateNames) {
        expect(await outside.catalog.dispatch(request), request.name)
          .toMatchObject({ ok: false, error: { kind: 'notFound' } });
      }
      for (const request of rejectedShapes) {
        expect(await outside.catalog.dispatch(request as unknown as CatalogRequest), request.name)
          .toMatchObject({ ok: false, error: { kind: 'invalid' } });
      }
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
