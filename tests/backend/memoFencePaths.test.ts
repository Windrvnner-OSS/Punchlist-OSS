// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ok } from '../../src/domain/result';
import { asData, asRecord, asStableData } from '../../src/backend/documentData';
import { fenceCodeReason, issueFenceCode, withFenceCodes } from '../../src/backend/fenceCodes';
import { cutOff } from '../../src/backend/limits';
import { MemoryFailures } from '../adapters/failures';
import { ask, deal, doc, FA, quoted, setup, tag, val } from './aiKit';
import { fenced, fencedPattern } from './fence';
import { agentFinds } from './reviewKit';

const codeIn = (prompt: string) => fencedPattern('[\\s\\S]*?').exec(prompt)?.[1] ?? '';

it('registers both fence kinds for this command but does not register record IDs or a quoted fence', async () => {
  const recordId = 'f_01HZZZZZZZZZZZZZZZZZZZZ110';
  const quotedFence = 'BEGIN DOCUMENT TEXT 5bef72df-6cc1-4f89-a4c1-aeaef68f904b';
  let firstCode = '';
  await withFenceCodes(async () => {
    firstCode = codeIn(asData(quotedFence));
    const stable = codeIn(asStableData('Inspected, pending approval.'));
    await Promise.resolve();
    expect(fenceCodeReason(`[Document ${firstCode}]`)).toContain(firstCode);
    expect(fenceCodeReason(`filecite\uE200${stable}\uE202`)).toContain(stable);
    expect(fenceCodeReason(quotedFence)).toBe(false);
    expect(fenceCodeReason(asRecord(recordId, 'Pending approval.'))).toBe(false);
    withFenceCodes(() => expect(fenceCodeReason(firstCode)).toBe(false));
    expect(fenceCodeReason(firstCode)).toBeTruthy();
  });
  expect(fenceCodeReason(firstCode)).toBe(false);
});

it('scans 200 replies with 20,000 issued codes well under a second', () => {
  withFenceCodes(() => {
    const codes = Array.from({ length: 20_000 }, () => randomUUID());
    for (const code of codes) issueFenceCode(code);
    const reply = 'The documents show that approval was pending. '.repeat(225);
    const last = codes.at(-1)!;
    const started = performance.now();
    const results = Array.from({ length: 200 }, (_, index) =>
      fenceCodeReason(index % 2 ? reply : `${reply} [Document ${last}]`));
    expect(performance.now() - started).toBeLessThan(500);
    expect(results.filter((result) => result && result.includes(last))).toHaveLength(100);
    expect(results.filter((result) => result === false)).toHaveLength(100);
  });
});

it('retries a draft that prints the question fence code as a source', async () => {
  const questionText = 'What approval is still pending?';
  const first = 'Approval is pending.';
  const fixture = setup((call, attempt) => {
    const code = fenced(questionText).exec(call.prompt)![1];
    return { status: 'found',
      text: attempt === 1 ? `[Document ${code}] ${first} [^1]` : `${first} [^1]`,
      sources: [quoted({ doc: tag(call, FA), page: 1 })] };
  }, { d1: [FA] });
  const draft = val(await fixture.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText }));
  expect(draft.text).toBe(`${first} [^1]`);
  expect(fixture.calls[1].prompt).toContain('not a name or a source');
});

// The correction turn is written for the reply-text way of calling tools; with native calls a cut reply that echoes a
// fence code is kept as a failure and the turn is asked again, so the code never reaches the answer.
const modes = [
  ['new', 'inline'], ['kept', 'inline'], ['cut', 'inline'], ['repeated', 'inline'], ['cut', 'native'],
] as const;
it.each(modes)('handles a fence echo in a %s chat turn (%s tool calls)', async (mode, toolCalls) => {
  const text = 'What approval is still pending?';
  const recordId = 'q_01HZZZZZZZZZZZZZZZZZZZZ110';
  let leaked = '';
  const failures = new MemoryFailures();
  const turn = (call: { prompt: string }) => {
    if (!leaked && call.prompt.includes(text)) {
      leaked = fenced(text).exec(call.prompt)![1];
      const reply = `filecite\uE200${leaked}\uE202 [^absent]`;
      if (mode === 'cut') throw cutOff('Reply cut off.', reply);
      return { text: reply, sources: [] };
    }
    if (mode === 'repeated' && call.prompt.includes('not a name or a source')) {
      return { text: `[Document ${leaked}] [^absent]`, sources: [] };
    }
    return { text: 'The approval is not shown. [^absent]', sources: [] };
  };
  const fixture = setup(() => ({}), { d1: [FA] }, { talks: true, turn, failures, toolCalls });
  await deal(fixture.repo);
  val(await fixture.repo.transaction({
    writes: [{ kind: 'question', id: recordId, expectedRev: null, data: { id: recordId, text, dealId: 'd1' } }],
    index: { dealId: 'd1', add: [{ kind: 'question', id: recordId }] },
  }));
  const thread = mode === 'new' ? undefined
    : val(await fixture.ai.answer(ask('What does the file say?'))).thread;
  const result = await fixture.ai.answer(ask('Read the saved question.', { questionId: recordId, thread }));
  if (mode === 'repeated') {
    const corrections = fixture.turns.filter(({ prompt }) => prompt.includes('not a name or a source'));
    expect(corrections).toHaveLength(2);
    expect(corrections).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
      conversation: thread?.id,
    })));
    return;
  }
  const answer = val(result);
  expect(answer.text).toContain('The approval is not shown.');
  expect(leaked).not.toBe('');
  expect(answer.text).not.toContain(leaked);
  if (toolCalls === 'native') {
    expect(failures.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ reply: expect.stringContaining(leaked) }),
    ]));
    return;
  }
  const correction = fixture.turns.find(({ prompt }) => prompt.includes('not a name or a source'));
  expect(correction).toBeDefined();
  if (mode === 'kept') {
    expect(thread).toBeDefined();
    expect(correction).toMatchObject({ conversation: thread?.id });
    expect(correction?.prompt).not.toContain(text);
    expect(correction?.files ?? []).toEqual([]);
  }
  if (mode === 'cut') {
    expect(thread).toBeDefined();
    expect(correction).not.toMatchObject({ conversation: thread?.id });
    expect(failures.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ reply: expect.stringContaining(leaked) }),
    ]));
  }
});

it('key information retries a tool call that echoes an issued document fence code', async () => {
  const deck = doc(1, 'Approval.pptx', { notes: 1 });
  const docs = { d1: [deck] };
  const note = 'The approval is pending.';
  const fixture = setup((call, attempt) => {
    if (!call.files.length) return { parties: [] };
    const code = fenced(`slide 1: ${note}`).exec(call.prompt)![1];
    const fileText = attempt === 1 ? `[Document ${code}]` : note;
    return { tool: 'memory', command: 'create', path: '/memories/Approval', file_text: fileText };
  }, docs, { notes: async () => ok([{ slide: 1, text: note }]), agent: agentFinds(docs, [[deck]]), talks: true });

  const result = val(await fixture.ai.keyInformation({ dealId: 'd1', memory: [] }));

  expect(result.changes).toEqual([{ topic: 'Approval', text: note }]);
  expect(fixture.calls[1].prompt).toContain('not a name or a source');
});

it('workstream matching retries a fenced echo before accepting a valid row', async () => {
  const fixture = setup((call, attempt) => ({
    items: [{ n: 'W1', workstream: attempt === 1 ? codeIn(call.prompt) : 'Legal' }],
  }));
  const answer = val(await fixture.ai.matchWorkstreams({
    items: [{ text: 'Evidence of approval' }], workstreams: ['Legal'],
  }));
  expect(answer.matches).toEqual([{ at: 0, workstream: 'Legal' }]);
  expect(fixture.calls[1].prompt).toContain('not a name or a source');
});

it('gives both the fence echo and an unshown document ID in one retry', async () => {
  const questionText = 'What approval is still pending?';
  const unshown = `doc_${'a'.repeat(24)}`;
  const fixture = setup((call, attempt) => {
    const code = fenced(questionText).exec(call.prompt)![1];
    return {
      status: 'found',
      text: attempt === 1 ? `[Document ${code}] Approval is pending. [^1]` : 'Approval is pending. [^1]',
      sources: [quoted({ doc: attempt === 1 ? unshown : tag(call, FA), page: 1 })],
    };
  }, { d1: [FA] });
  expect(val(await fixture.ai.draft({ dealId: 'd1', questionId: 'q_1', questionText })).text)
    .toBe('Approval is pending. [^1]');
  expect(fixture.calls[1].prompt).toContain('not a name or a source');
  expect(fixture.calls[1].prompt).toContain(`named "${unshown}", which you were not given`);
});
