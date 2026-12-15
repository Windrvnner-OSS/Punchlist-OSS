// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { withStopSignal } from '../../src/backend/signInToken';
import { Mem } from '../adapters/memRepo';
import { ModelError } from '../../src/backend/modelError';
import type { ConverseInput } from '../../src/backend/service';
import { MemoryFailures } from '../adapters/failures';
import { FA, lockupChecklist, setup, val } from './aiKit';
import { withEvidenceDocs } from './evidenceDocsKit';
import { itemsIn, OK } from './reviewKit';

const previous = 'Historical facility was 80 million.';
const path = '/memories/facility';
const dealId = 'd1';

async function room(shared?: Mem, options?: Parameters<typeof setup>[2]) {
  const failures = new MemoryFailures();
  const world = setup(
    (call) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, ...OK(call) })) }),
    { [dealId]: [FA] }, {
      checklist: () => lockupChecklist, talks: true, samplePercent: 0, failures, shared, ...options,
    },
  );
  const data = { id: dealId, name: 'Example deal', memory: [{ topic: 'facility', text: previous }] };
  val(await world.repo.transaction({
    writes: [{ kind: 'deal', id: dealId, data, expectedRev: null }],
    index: { dealId: '_', add: [{ kind: 'deal', id: dealId }] },
  }));
  val(await world.ai.firstPass(dealId));
  return { ...world, data, failures };
}

const modes = ['standard', 'quick'] as const;

it.each(modes)('journals memory changes made during a %s document check', async (mode) => {
  const { ai, repo, svc, data } = await room();
  const converse = svc.converse.bind(svc);
  const memoryTurns: ConverseInput[] = [];
  const model = mode === 'quick' ? 'fast' : 'standard';
  let rows = '';
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.model !== model || input.tools?.length !== 1 || input.tools[0].name !== 'memory') {
      return converse(input);
    }
    memoryTurns.push(input);
    const conversation = 'check memory';
    if (input.conversation) return { text: rows, conversation };
    const listing = itemsIn({ model, prompt: input.prompt, files: [] });
    rows = JSON.stringify({
      items: listing.map(({ tag }) => ({ id: tag, result: 'ok', where: [{ doc: FA.docId, page: 1 }] })),
    });
    const args = { command: 'str_replace', path, old_str: '80', new_str: '90' };
    return { text: '', conversation, calls: [{ id: 'edit', name: 'memory', args }] };
  });

  const summary = val(await ai.checkAll({ dealId, deep: mode === 'standard' }));

  expect(summary).toMatchObject({ memory: [{ topic: 'facility', text: 'Historical facility was 90 million.' }] });
  expect(memoryTurns[0].files).toHaveLength(1);
  expect(memoryTurns[0].prompt).not.toContain(previous);
  expect(memoryTurns[0].system).not.toContain(previous);
  expect(memoryTurns[1].conversation).toBe('check memory');
  expect(memoryTurns[1].results?.[0]).toMatchObject({ id: 'edit', isError: false });
  expect(val(await repo.get('deal', dealId))?.envelope.data).toMatchObject({ memory: data.memory });
});

it.each(modes)('keeps the acknowledged edit and diagnostic when a %s check memory retry fails', async (mode) => {
  const { ai, svc, failures } = await room(undefined, { retry: { retries: 1, waitMs: 0 } });
  const model = mode === 'quick' ? 'fast' : 'standard';
  const message = 'HTTP 400: integration refused the memory tool';
  const converse = svc.converse.bind(svc);
  let attempts = 0;
  let retryView: string | undefined;
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.model !== model || input.tools?.length !== 1 || input.tools[0].name !== 'memory') {
      return converse(input);
    }
    if (!input.conversation) {
      attempts++;
      const args = attempts === 1
        ? { command: 'str_replace', path, old_str: '80', new_str: '90' }
        : { command: 'view', path };
      return { text: '', conversation: 'check', calls: [{ id: 'edit', name: 'memory', args }] };
    }
    expect(input.results?.[0]).toMatchObject({ id: 'edit', isError: false });
    if (attempts === 1) throw Object.assign(new Error('Provider temporarily unavailable'), { status: 503 });
    retryView = input.results?.[0].text;
    throw new ModelError(message, undefined, { status: 400, retryable: false });
  });

  const result = await ai.checkAll({ dealId, deep: mode === 'standard' });

  expect(retryView).toContain('Historical facility was 90 million.');
  expect(val(result)).toMatchObject({
    at: null, unchecked: { items: 1 },
    memory: [{ topic: 'facility', text: 'Historical facility was 90 million.' }],
  });
  expect(val(await ai.checklist(dealId))[0]).toMatchObject({ why: `claude (${model}): ${message}` });
  expect(failures.lines.map(({ cause }) => cause)).toContain(`claude (${model}): ${message}`);
});

it.each(modes)('rejects a citation to an unshown document after memory turns in a %s check', async (mode) => {
  const { ai, svc, failures } = await room();
  const converse = svc.converse.bind(svc);
  let rows = '';
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.length !== 1 || input.tools[0].name !== 'memory') return converse(input);
    const conversation = 'check';
    if (input.conversation) return { text: rows, conversation };
    const items = itemsIn({ model: input.model, prompt: input.prompt, files: [] });
    rows = JSON.stringify({
      items: items.map(({ tag }) => ({ id: tag, result: 'ok', where: [{ doc: 'd_missing', page: 1 }] })),
    });
    const args = { command: 'view', path };
    return { text: '', conversation, calls: [{ id: 'view', name: 'memory', args }] };
  });

  val(await ai.checkAll({ dealId, deep: mode === 'standard' }));

  expect(val(await ai.checklist(dealId))[0].sources ?? []).not.toContainEqual(
    expect.objectContaining({ docId: 'd_missing' }),
  );
  const model = mode === 'quick' ? 'fast' : 'standard';
  expect(failures.lines).toContainEqual(expect.objectContaining({
    cause: expect.stringMatching(new RegExp(String.raw`claude \(${model}\):[\s\S]*d_missing`)),
  }));
});


it('returns journaled memory when a foreground check stops', async () => {
  const shared = new Mem();
  const { ai, svc } = await room(shared);
  const stop = new AbortController();
  const append = shared.append.bind(shared);
  vi.spyOn(shared, 'append').mockImplementation((name, text) => {
    append(name, text);
    if (name.startsWith('checks-') && text.includes('"agentMemory"')) {
      stop.abort(new Error('Stopped after accepting memory'));
    }
  });
  const converse = svc.converse.bind(svc);
  let rows = '';
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.[0]?.name !== 'memory') return converse(input);
    const conversation = 'check memory';
    if (input.conversation) {
      return { text: rows, conversation };
    }
    const listing = itemsIn({ model: input.model, prompt: input.prompt, files: [] });
    rows = JSON.stringify({
      items: listing.map(({ tag }) => ({ id: tag, result: 'ok', where: [{ doc: FA.docId, page: 1 }] })),
    });
    const args = { command: 'str_replace', path, old_str: '80', new_str: '90' };
    return { text: '', conversation, calls: [{ id: 'edit', name: 'memory', args }] };
  });
  try {
    const result = await withStopSignal(stop.signal, () => ai.checkAll({ dealId, deep: true }));
    expect(result).toMatchObject({
      ok: false,
      error: {
        reason: 'stopped', message: 'Stopped after accepting memory',
        agentMemory: { memory: [{ topic: 'facility', text: 'Historical facility was 90 million.' }] },
      },
    });
  } finally {
    await ai.close();
  }
});


it('returns an accepted memory round when source validation fails after the model reply', async () => {
  const shared = new Mem();
  const diagnostic = 'The source confirmation could not complete';
  let replied = false;
  const docs = withEvidenceDocs({
    records: () => [FA],
    attachedRoom: () => 'Attachments',
    wanted: async () => [{ docId: FA.docId, name: FA.name, read: () => new Uint8Array() }],
    confirmPresent: async (_dealId: string, ids: readonly string[]) => {
      if (replied) throw Object.assign(new Error(diagnostic), { code: 'EIO' });
      return { present: [...ids], missing: [] };
    },
  });
  const { ai, svc } = await room(shared, {
    docs, now: Date.now, timing: { watch: 5, retryFirst: 1_000, giveUp: 50 },
  });
  const converse = svc.converse.bind(svc);
  let rows = '';
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.[0]?.name !== 'memory') return converse(input);
    const conversation = 'check memory';
    if (input.conversation) {
      replied = true;
      return { text: rows, conversation };
    }
    const listing = itemsIn({ model: input.model, prompt: input.prompt, files: [] });
    rows = JSON.stringify({
      items: listing.map(({ tag }) => ({ id: tag, result: 'ok', where: [{ doc: FA.docId, page: 1 }] })),
    });
    const args = { command: 'str_replace', path, old_str: '80', new_str: '90' };
    return { text: '', conversation, calls: [{ id: 'edit', name: 'memory', args }] };
  });
  try {
    const result = await ai.checkAll({ dealId, deep: true });
    expect(replied).toBe(true);
    expect(val(result)).toMatchObject({
      at: null, unchecked: { items: 1 },
      memory: [{ topic: 'facility', text: 'Historical facility was 90 million.' }],
    });
  } finally {
    await ai.close();
  }
});
