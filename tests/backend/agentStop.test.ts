// @vitest-environment node
import { withEvidenceDocs } from './evidenceDocsKit';
import { expect, test } from 'vitest';
import type { AgentRun } from '../../src/backend/agentRun';
import { inToolScope } from '../../src/backend/agentStop';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';
import { control } from '../../src/control';
import { nodeAi } from '../../src/backend/ai';
import { openAiService } from '../../src/backend/openai';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { CitationModel as StandInService } from './citationModel';
import { quotedPage } from './citedReplyKit';
import { ask, clock, doc, Mem } from './folderReadKit';
import { deal, finding, holdUntil } from './reviewKit';
import { memRepo } from '../adapters/memRepo';
import { deferred } from '../fixtures/deferred';

function response(reply: object, id: number): Response {
  return Response.json({
    id: `response_${id}`, status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(reply) }] }],
  });
}

function stoppableFolder() {
  const records = Array.from({ length: 2_000 }, (_, index) =>
    doc(`Permits/Permit ${index.toString().padStart(4, '0')}.pdf`));
  const quote = 'The permit expires in 2030.';
  const blockedBatch = deferred<void>();
  let blocked = 0;
  let keptId = '';
  let turns = 0;
  let sent = 0;
  let finalPrompt = '';
  let aborts = 0;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    const id = ++sent;
    if (body.model !== 'fast') {
      turns++;
      if (turns === 1) return response({ tool_calls: [
        { tool: 'folder', folder: 'Permits', lookFor: 'expiry' },
        { tool: 'folder', folder: 'Permits', lookFor: 'renewals' },
      ] }, id);
      finalPrompt = JSON.stringify(body.input);
      return response({ text: [[{ sentence: quote, cites: [1] }]], sources: [quotedPage(keptId, 1, quote)] }, id);
    }
    if (!keptId) {
      const text = JSON.stringify(body.input);
      keptId = /doc_[0-9a-f]{24}/.exec(text)?.[0] ?? '';
      return response({ text: [[{ sentence: quote, cites: [1] }]], sources: [quotedPage(keptId, 1, quote)] }, id);
    }
    blocked++;
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborts++;
        reject(init.signal?.reason);
      }, { once: true });
      if (blocked === control.limits.modelAtOnce) blockedBatch.resolve();
    });
  };
  const service = openAiService({
    base: 'https://models.example/v1', route: 'azure', key: 'fixture',
    models: { fast: 'fast', standard: 'standard', thorough: 'thorough' }, fetch, maxRetries: 0,
  });
  const ai = nodeAi({
    service, repo: memRepo(clock), clock, folderDocs: records.length, width: 1,
    keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0, clock }),
    docs: withEvidenceDocs({
      records: () => records,
      attachedRoom: () => 'Attachments',
      wanted: async (_dealId, ids) => records.filter(({ docId }) => ids.includes(docId))
        .map(({ docId, name }) => ({ docId, name, read: () => Buffer.from('%PDF-1.7\n') })),
    }),
  });
  const result = () => ({ blocked, keptId, turns, aborts, finalPrompt });
  return { ai, quote, blockedBatch: blockedBatch.promise, result };
}

test.each(['person', 'host'])('handles a %s stop during a connector folder batch', async (kind) => {
  const { ai, quote, blockedBatch, result: state } = stoppableFolder();
  const ambient = new AbortController();
  try {
    const input = { ...ask('Check the permits.'), runId: 'stoppable' };
    const result = withStopSignal(ambient.signal, () => ai.answer(input));
    // Every slot is blocked after the first job has recorded its successful batch.
    await Promise.race([blockedBatch, result]);
    expect(state().blocked).toBe(control.limits.modelAtOnce);
    if (kind === 'person') {
      expect(await ai.stop!('stoppable')).toMatchObject({ ok: true, value: true });
      expect(await result).toMatchObject({
        ok: true, value: { ending: 'stopped', text: `${quote} [^1]`, sources: [{ docId: state().keptId }] },
      });
      expect(state().finalPrompt).toContain('The person stopped the research before this tool was used.');
    } else {
      ambient.abort(new Error('Host is stopping'));
      expect(await result).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
      expect(state().turns).toBe(1);
    }
    expect(state().aborts).toBe(state().blocked);
  } finally {
    ambient.abort();
    await ai.close();
  }
});

test('a Stop during the final answer leaves that call on the host signal', async () => {
  const records = Array.from({ length: 2_000 }, (_, index) => doc(`Folder/File ${index}.pdf`));
  const ambient = new AbortController();
  let waiting = false;
  let release!: () => void;
  const final = new Promise<void>((resolve) => { release = resolve; });
  const signals: (AbortSignal | undefined)[] = [];
  const service = new StandInService(async ({ prompt, system }) => {
    if (!system?.includes('You work in turns')) return '{}';
    if (prompt.includes('This is turn 1')) return JSON.stringify({ tool: 'search', what: 'qa', query: 'status' });
    signals.push(currentStopSignal());
    waiting = true;
    await final;
    return JSON.stringify({ text: 'No additional evidence.', sources: [] });
  });
  (service as { converse?: unknown }).converse = undefined;
  const ai = nodeAi({
    service, clock, repo: memRepo(clock), turns: 2,
    keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0, clock }),
    docs: withEvidenceDocs({ records: () => records, attachedRoom: () => 'Attachments', wanted: async () => [] }),
  });
  try {
    const result = withStopSignal(ambient.signal, () => ai.answer({ ...ask('Any updates?'), runId: 'answering' }));
    await holdUntil(() => waiting);
    expect(await ai.stop!('answering')).toMatchObject({ ok: true, value: true });
    release();
    expect(await result).toMatchObject({ ok: true, value: { text: 'No additional evidence.' } });
    expect(signals).toEqual([ambient.signal]);
  } finally {
    release();
    await ai.close();
  }
});

test('stops a brief call in flight and finishes the chat without it', async () => {
  let briefing = false;
  let aborted = false;
  let calls = 0;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const id = ++calls;
    const { input } = JSON.parse(String(init?.body));
    if (!JSON.stringify(input).includes('These are the open findings on a deal')) {
      const text = [[{ sentence: 'The brief was not completed.', absent: true }]];
      return response(id === 1 ? { tool: 'brief' } : { text, sources: [] }, id);
    }
    briefing = true;
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(init.signal?.reason);
      }, { once: true });
    });
  };
  const service = openAiService({
    base: 'https://models.example/v1', route: 'azure', key: 'fixture',
    models: { fast: 'fast', standard: 'standard', thorough: 'thorough' }, fetch, maxRetries: 0,
  });
  const repo = memRepo(clock);
  await deal(repo);
  await finding(repo, 'f_1', 'Interconnection permit expires before commissioning');
  const ai = nodeAi({
    service, clock, repo,
    keeper: new StoreKeeper(service, new Mem(), { recheckMs: 0, clock }),
    docs: withEvidenceDocs({ records: () => [], attachedRoom: () => 'Attachments', wanted: async () => [] }),
  });
  const ambient = new AbortController();
  try {
    const input = { ...ask('Catch me up.'), runId: 'briefing' };
    const result = withStopSignal(ambient.signal, () => ai.answer(input));
    await holdUntil(() => briefing);
    expect(await ai.stop!('briefing')).toMatchObject({ ok: true, value: true });
    expect(await result).toMatchObject({
      ok: true, value: {
        ending: 'stopped', text: 'The brief was not completed. [^absent]',
        research: { steps: expect.arrayContaining([expect.objectContaining({ result: 'stopped', done: true })]) },
      },
    });
    expect(aborted).toBe(true);
  } finally {
    ambient.abort();
    await ai.close();
  }
});

function toolScope(toolStop: AbortController) {
  const run = { progress: { toolStop } } as AgentRun;
  return inToolScope(run, async () => currentStopSignal());
}

test('preserves the tool signal identity without an ambient stop', async () => {
  const tool = new AbortController();
  expect(await toolScope(tool)).toBe(tool.signal);
});

test('keeps the ambient reason when both tool and ambient signals are already stopped', async () => {
  const tool = new AbortController();
  tool.abort(new Error('Tool already stopped'));
  const reason = new Error('Ambient already stopped');
  const ambient = AbortSignal.abort(reason);
  expect((await withStopSignal(ambient, () => toolScope(tool)))?.reason).toBe(reason);
});
