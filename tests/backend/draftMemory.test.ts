// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { cutOff } from '../../src/backend/modelError';
import type { RetryOptions } from '../../src/backend/retry';
import type { ConverseInput } from '../../src/backend/service';
import { MODEL_TEXT_MAX } from '../../src/domain/importExport';
import { MemoryFailures } from '../adapters/failures';
import { FA, TS, quoted, setup, val } from './aiKit';
import { agentFinds, earlierFinds, qid, question, setup as reviewRoom } from './reviewKit';

const previous = 'Historical facility was 80 million.';
const updated = 'Historical facility was 90 million.';
const draft = { dealId: 'd1', questionId: 'q_1', questionText: 'Confirm the lock-up ratio.' };
const path = '/memories/facility';

async function room(options: {
  retry?: RetryOptions;
  turns?: number; extra?: { topic: string; text: string }[]; twoRounds?: boolean;
} = {}) {
  const { turns, extra = [], twoRounds } = options;
  const failures = new MemoryFailures();
  const documents = twoRounds ? [FA, TS] : [FA];
  const world = setup(() => ({ status: 'none' }), { d1: documents }, {
    talks: true, turns, failures, ...(options.retry ? { retry: options.retry } : {}),
    ...(twoRounds ? { width: 1, agent: agentFinds({ d1: documents }, [[FA], [TS]]) } : {}),
  });
  const data = { id: 'd1', name: 'Example deal', memory: [{ topic: 'facility', text: previous }, ...extra] };
  val(await world.repo.transaction({
    writes: [{ kind: 'deal', id: 'd1', data, expectedRev: null }],
    index: { dealId: '_', add: [{ kind: 'deal', id: 'd1' }] },
  }));
  return { ...world, failures };
}

it('drafts from the documents and reads memory in that same conversation', async () => {
  const { ai, svc } = await room();
  const turns: ConverseInput[] = [];
  const response = 'A'.repeat(MODEL_TEXT_MAX - 1) + '.';
  const text = JSON.stringify({
    status: 'found', text: [[{ sentence: response, cites: [1] }]],
    sources: [quoted({ doc: FA.docId, page: 1 })],
  });
  const converse = svc.converse.bind(svc);
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.length !== 1 || input.tools[0].name !== 'memory') return converse(input);
    turns.push(input);
    const conversation = 'draft';
    if (!input.conversation) {
      return { text: '', conversation, calls: [{ id: 'view', name: 'memory', args: { command: 'view', path } }] };
    }
    if (input.results?.[0].id === 'view') {
      const args = { command: 'str_replace', path, old_str: '80', new_str: '90' };
      return { text: '', conversation, calls: [{ id: 'edit', name: 'memory', args }] };
    }
    return { text, conversation };
  });

  expect(val(await ai.draft(draft))).toMatchObject({
    status: 'found', text: response + ' [^1]', sources: [{ docId: FA.docId }],
    memory: [{ topic: 'facility', text: updated }],
  });
  expect(turns).toHaveLength(3);
  expect(turns[0].files).toHaveLength(1);
  expect(turns[0].prompt).not.toContain(previous);
  expect(turns[0].system).not.toContain(previous);
  expect(turns[0].system).toContain('Start by viewing /memories');
  expect(turns[1].conversation).toBe('draft');
  expect(turns[1].results?.[0].text).toContain(previous);
  expect(turns[2].conversation).toBe('draft');
  expect(turns[2].results?.[0].id).toBe('edit');
});

it('keeps the provider error and acknowledged edit when a draft memory conversation fails', async () => {
  const { ai, svc } = await room();
  const converse = svc.converse.bind(svc);
  const message = 'HTTP 400: integration refused the memory tool';
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.length !== 1 || input.tools[0].name !== 'memory') return converse(input);
    if (!input.conversation) {
      const args = { command: 'str_replace', path, old_str: '80', new_str: '90' };
      return { text: '', conversation: 'draft', calls: [{ id: 'view', name: 'memory', args }] };
    }
    expect(input.results?.[0]).toMatchObject({ isError: false });
    throw Object.assign(new Error(message), { status: 400 });
  });

  expect(await ai.draft(draft)).toMatchObject({
    ok: false, error: {
      cause: [`claude (standard): ${message}`, `Unread documents: ${FA.name}`].join('\n'),
      agentMemory: { memory: [{ topic: 'facility', text: updated }] },
    },
  });
});

it('keeps memory and literal reused answers when no documents bear on the draft', async () => {
  const earlier = earlierFinds('lock-up ratio', /lock-up ratio/);
  const { ai, repo, svc } = reviewRoom(() => ({ status: 'none' }), {}, { earlier });
  const data = { id: 'd1', name: 'Example deal', memory: [{ topic: 'facility', text: previous }] };
  val(await repo.transaction({
    writes: [{ kind: 'deal', id: 'd1', data, expectedRev: null }],
    index: { dealId: '_', add: [{ kind: 'deal', id: 'd1' }] },
  }));
  const earlierText = 'It was 1.25x before amendment.';
  await question(repo, qid(1), 1, 'What is the lock-up ratio?', earlierText, {
    status: 'answered', askedBy: 'Lender B',
  });
  const converse = svc.converse.bind(svc);
  const calls: ConverseInput[] = [];
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.length !== 1 || input.tools[0].name !== 'memory') return converse(input);
    calls.push(input);
    const conversation = 'earlier draft';
    if (!input.conversation) {
      const args = { command: 'str_replace', path, old_str: '80', new_str: '90' };
      return { text: '', conversation, calls: [{ id: 'edit', name: 'memory', args }] };
    }
    const text = JSON.stringify({ status: 'found', text: [], reused: [qid(1)] });
    return { text, conversation };
  });

  const result = val(await ai.draft({ ...draft, questionId: qid(2) }));

  expect(result).toMatchObject({
    status: 'found', text: '', quotation: `As answered to Lender B (Q1): ${earlierText}`, sources: [],
    memory: [{ topic: 'facility', text: updated }],
  });
  expect(calls).toHaveLength(2);
  expect(calls[0].prompt).toContain(earlierText);
  expect(calls[0].prompt).not.toContain(previous);
  expect(calls[0].files).toBeUndefined();
  expect(calls[1].conversation).toBe('earlier draft');
});

it('answers a draft for a large deal on the last turn of the check agent budget', async () => {
  const turns = 4;
  const { ai, svc } = await room({
    turns,
    extra: Array.from({ length: 2_000 }, (_, index) => ({
      topic: `Facility amendment ${index + 1}`,
      text: `The amendment revises the quarterly lock-up ratio for facility ${index + 1}.`,
    })),
  });
  const converse = svc.converse.bind(svc);
  let used = 0;
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.length !== 1 || input.tools[0].name !== 'memory') return converse(input);
    const conversation = 'large draft';
    used++;
    if (used === turns) {
      expect(input.results?.[0].text).toContain('quarterly lock-up ratio for facility 2000');
      const text = JSON.stringify({
        status: 'found', text: [[{ sentence: 'The ratio is 1.25x.', cites: [1] }]],
        sources: [quoted({ doc: FA.docId, page: 1 })],
      });
      return { text, conversation };
    }
    const args = { command: 'view', path: used === 1 ? '/memories' : '/memories/Facility amendment 2000' };
    return { text: '', conversation, calls: [{ id: `view-${used}`, name: 'memory', args }] };
  });

  expect(val(await ai.draft(draft))).toMatchObject({ status: 'found', text: 'The ratio is 1.25x. [^1]' });
  expect(used).toBe(turns);
});

it('retries a failed draft with its acknowledged memory edit', async () => {
  const { ai, svc } = await room();
  const converse = svc.converse.bind(svc);
  let attempt = 0;
  let retryView: string | undefined;
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.length !== 1 || input.tools[0].name !== 'memory') return converse(input);
    if (!input.conversation) {
      attempt++;
      const args = attempt === 1
        ? { command: 'str_replace', path, old_str: '80', new_str: '90' }
        : { command: 'view', path };
      return { text: '', conversation: `draft ${attempt}`, calls: [{ id: 'memory', name: 'memory', args }] };
    }
    if (attempt === 1) {
      expect(input.results?.[0]).toMatchObject({ isError: false });
      throw Object.assign(new Error('Provider temporarily unavailable'), { status: 503 });
    }
    retryView = input.results?.[0].text;
    return { text: '{"status":"none"}', conversation: input.conversation };
  });

  expect(val(await ai.draft(draft))).toEqual({
    status: 'none', text: '', sources: [], memory: [{ topic: 'facility', text: updated }],
  });
  expect(attempt).toBe(2);
  expect(retryView).toContain(updated);
});

const unsuccessfulReplies = ['exhausted retries', 'cut-off'] as const;

it.each(unsuccessfulReplies)('keeps the first draft attempt’s acknowledged edit after %s', async (kind) => {
  const { ai, svc } = await room({ retry: { retries: 1, sleep: async () => {} } });
  const converse = svc.converse.bind(svc);
  const message = 'Provider stopped before delivering the final reply';
  let attempt = 0;
  let retryView: string | undefined;
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.[0]?.name !== 'memory') return converse(input);
    if (!input.conversation) {
      attempt++;
      const args = attempt === 1
        ? { command: 'str_replace', path, old_str: '80', new_str: '90' }
        : { command: 'view', path };
      return { text: '', conversation: `draft ${attempt}`, calls: [{ id: 'edit', name: 'memory', args }] };
    }
    expect(input.results?.[0]).toMatchObject({ isError: false });
    if (attempt === 2) retryView = input.results?.[0].text;
    if (kind === 'cut-off') throw cutOff(message);
    throw Object.assign(new Error(message), { status: 503 });
  });

  expect(await ai.draft(draft)).toMatchObject({
    ok: false, error: {
      cause: expect.stringContaining(message),
      agentMemory: { memory: [{ topic: 'facility', text: updated }] },
    },
  });
  expect(attempt).toBe(2);
  expect(retryView).toContain(updated);
});

it('does not accept draft text from a turn still calling a tool when the budget expires', async () => {
  const { ai, svc } = await room({ turns: 3 });
  const converse = svc.converse.bind(svc);
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.length !== 1 || input.tools[0].name !== 'memory') return converse(input);
    const text = JSON.stringify({
      status: 'found', text: [[{ sentence: 'The ratio is 1.25x.', cites: [1] }]],
      sources: [quoted({ doc: FA.docId, page: 1 })],
    });
    const args = { command: 'str_replace', path, old_str: '80', new_str: '90' };
    return { text, conversation: 'unfinished draft', calls: [{ id: 'edit', name: 'memory', args }] };
  });

  expect(await ai.draft(draft)).toMatchObject({
    ok: false, error: { cause: expect.stringContaining('The turn limit was reached during a memory call.') },
  });
});

it('rejects an unshown source in a draft after the memory turn', async () => {
  const { ai, svc, failures } = await room();
  const converse = svc.converse.bind(svc);
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.length !== 1 || input.tools[0].name !== 'memory') return converse(input);
    const conversation = 'draft';
    if (!input.conversation) {
      const args = { command: 'str_replace', path, old_str: '80', new_str: '90' };
      return { text: '', conversation, calls: [{ id: 'edit', name: 'memory', args }] };
    }
    const text = JSON.stringify({
      status: 'found', text: [[{ sentence: 'The ratio is 1.25x.', cites: [1] }]],
      sources: [quoted({ doc: 'd_missing', page: 1 })],
    });
    return { text, conversation };
  });

  expect(await ai.draft(draft)).toMatchObject({ ok: false });
  expect(failures.lines.map(({ cause }) => cause)).toContainEqual(expect.stringContaining('d_missing'));
});

it('keeps a memory edit when the draft answer passes the existing JSON repair', async () => {
  const { ai, svc } = await room();
  const converse = svc.converse.bind(svc);
  const complete = svc.complete.bind(svc);
  const answer = 'I found the answer in the agreement.';
  const repaired = JSON.stringify({
    status: 'found', text: [[{ sentence: 'The ratio is 1.25x.', cites: [1] }]],
    sources: [quoted({ doc: FA.docId, page: 1 })],
  });
  vi.spyOn(svc, 'complete').mockImplementation((input, ...rest) =>
    input.prompt.includes('It cannot be read as written') ? Promise.resolve(repaired) : complete(input, ...rest));
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.length !== 1 || input.tools[0].name !== 'memory') return converse(input);
    const conversation = 'repaired draft';
    if (input.conversation) return { text: answer, conversation };
    const args = { command: 'str_replace', path, old_str: '80', new_str: '90' };
    return { text: '', conversation, calls: [{ id: 'edit', name: 'memory', args }] };
  });

  expect(val(await ai.draft(draft))).toMatchObject({
    status: 'found', text: 'The ratio is 1.25x. [^1]', sources: [{ docId: FA.docId }],
    memory: [{ topic: 'facility', text: updated }],
  });
});

it('returns memory from the accepted document round when a later draft round fails', async () => {
  const { ai, svc } = await room({ twoRounds: true });
  const converse = svc.converse.bind(svc);
  let rounds = 0;
  const message = 'Provider refused the next document';
  vi.spyOn(svc, 'converse').mockImplementation(async (input) => {
    if (input.tools?.length !== 1 || input.tools[0].name !== 'memory') return converse(input);
    if (!input.conversation && ++rounds === 1) {
      const args = { command: 'str_replace', path, old_str: '80', new_str: '90' };
      return { text: '', conversation: 'first round', calls: [{ id: 'edit', name: 'memory', args }] };
    }
    if (input.conversation === 'first round') {
      const text = JSON.stringify({ status: 'none', need: [TS.name] });
      return { text, conversation: input.conversation };
    }
    throw Object.assign(new Error(message), { status: 400 });
  });

  expect(await ai.draft(draft)).toMatchObject({
    ok: false, error: {
      cause: expect.stringContaining(message),
      agentMemory: { memory: [{ topic: 'facility', text: updated }] },
    },
  });
});
