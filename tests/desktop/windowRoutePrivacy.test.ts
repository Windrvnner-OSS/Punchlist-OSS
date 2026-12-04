// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import type { CatalogRequest } from '../../src/app/dispatchCatalog';
import { resultValue } from '../../src/domain/result';
import {
  buildFixture, cleanFixture, fixture, fixtureConnector, processHost, processTimeout, seed,
} from './hostLifecycleHarness';

test('inherited and outside callers refuse the private window routes and request fields', async () => {
  const enabled = await buildFixture();
  try {
    const options = fixture();
    const { dealId, questionId } = await seed(options);
    const host = await processHost(options);
    const connect = await fixtureConnector(enabled);
    const outside = resultValue(await connect(options.install, 'outside'));
    try {
      const inherited = (value: CatalogRequest) => {
        const id = randomUUID();
        host.ipc.send('command', { kind: 'catalog.dispatch', id, value });
        return host.ipc.next(id);
      };
      const target = { dealId, questionId };
      const privateNames = [
        { name: 'PatchPreferences', input: target },
        { name: 'SelectResponseMerge', input: { ...target, rev: 1, seen: null, again: false } },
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
      for (const send of [inherited, (request: CatalogRequest) => outside.catalog.dispatch(request)]) {
        for (const request of privateNames) {
          expect(await send(request), request.name).toMatchObject({ ok: false, error: { kind: 'notFound' } });
        }
        for (const request of rejectedShapes) {
          expect(await send(request), request.name).toMatchObject({ ok: false, error: { kind: 'invalid' } });
        }
      }
    } finally {
      await outside.close();
      await host.close();
    }
  } finally {
    cleanFixture(enabled);
  }
}, processTimeout);
