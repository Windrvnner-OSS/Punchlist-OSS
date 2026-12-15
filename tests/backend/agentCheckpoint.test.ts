import { describe, expect, it, test } from 'vitest';
import { buildCheckpoint, modelSummary, summarizePart } from '../../src/backend/agentCheckpoint';
import { RunLedger } from '../../src/backend/agentLedger';
import { AgentRun } from '../../src/backend/agentRun';
import { KeptConversation, type Turn } from '../../src/backend/agentTalk';
import { estimateTokens } from '../../src/backend/agentBudget';
import { answerHistory } from '../../src/backend/fencedPrompts';
import type { AgentKit, AgentQuestion, Ask, Run } from '../../src/backend/agentKit';
import { prepareSources } from '../../src/backend/presentSources';
import { installErrorNotes } from '../../src/ports/errorNotes';

test('summarizes every original across bounded requests and retains an index by call', async () => {
  const ledger = new RunLedger();
  for (let turn = 0; turn < 25; turn++) ledger.add(`search page ${turn + 1}`, 'a'.repeat(35_000));
  let input = '';
  const result = await buildCheckpoint(ledger.entries, undefined, 10_000, async (text) => {
    expect(Buffer.byteLength(text)).toBeLessThan(30_000);
    input += text;
    return 'Research continues.';
  });
  expect(input.match(/a/g)?.length).toBeGreaterThanOrEqual(875_000);
  expect(result.covers).toBe(25);
  expect(result.index.split('\n')).toHaveLength(25);
  expect(ledger.entries[0].text).toHaveLength(35_000);
});

test('fails instead of repeatedly summarizing a result that does not shrink', async () => {
  const ledger = new RunLedger();
  for (let turn = 0; turn < 25; turn++) ledger.add('search', 'a'.repeat(35_000));
  await expect(buildCheckpoint(ledger.entries, undefined, 10_000, async (text) => text))
    .rejects.toThrow('did not shrink');
});

test('folds 2,000 handles into a call index over eight successive checkpoints', async () => {
  const ledger = new RunLedger();
  let checkpoint: Awaited<ReturnType<typeof buildCheckpoint>> | undefined;
  const identified = new Set<string>();
  let calls = 0;
  for (let part = 0; part < 8; part++) {
    const handles = Array.from({ length: 250 }, (_, index) => {
      const id = (part * 250 + index).toString(16).padStart(24, '0');
      return `doc_${id}`;
    });
    ledger.add(`search page ${part + 1}`, handles.join('\n'));
    checkpoint = await buildCheckpoint(ledger.entries, checkpoint, 10_000, async (text) => {
      calls++;
      for (const handle of text.match(/doc_[a-f0-9]{24}/g) ?? []) {
        expect(identified.has(handle)).toBe(false);
        identified.add(handle);
      }
      return 'The previous evidence was reviewed.';
    });
    expect(checkpoint.index.split('\n')).toHaveLength(part + 1);
    expect(checkpoint.index).not.toContain('doc_');
  }
  expect(calls).toBe(8);
  expect(identified.size).toBe(2_000);
});

test('keeps pinned results verbatim alongside the newest result', () => {
  const ledger = new RunLedger();
  const pinned = ledger.add('add questions', '  A pasted result.\n', undefined, true);
  ledger.add('search page 1', 'Earlier research.');
  const tail = Array.from({ length: 23 }, (_, index) => ledger.add(`search page ${index + 2}`, 'Research continues.'));
  ledger.checkpoint = { covers: ledger.entries.length - 1, index: 'Earlier calls', prose: 'Earlier summary.' };
  const view = ledger.numbered();
  expect(view).toContain(pinned.text);
  expect(view).toContain(tail.at(-1)?.text);
  expect(view).not.toContain('Earlier research.');
  expect(ledger.entries[1].text).toBe('Earlier research.');
});

test('accepts an exact cross-deal document handle in a summary', async () => {
  const handle = 'd_01HZX3K9Q4V7M2B5N8C1D6E0FG/doc_000000000000000000000001';
  const reply = { summary: `Reviewed ${handle}.` };
  const kit = {
    askJson: async ({ unusable }: Ask) => unusable?.(JSON.stringify(reply)) ? null : reply,
  };
  await expect(modelSummary(kit, 'standard', new Set([handle]))(handle)).resolves.toBe(reply.summary);
  await expect(modelSummary(kit, 'standard', new Set())(handle)).rejects.toThrow('No usable summary');
});

test('covers pinned entries without sending them to the summarizer', async () => {
  const ledger = new RunLedger();
  ledger.add('add_questions (1 entry)', 'Pasted wording stays verbatim.', undefined, true);
  ledger.add('search qa', 'Earlier research.');
  const result = await buildCheckpoint(ledger.entries, undefined, 10_000, async (prompt) => {
    expect(prompt).not.toContain('Pasted wording stays verbatim.');
    expect(prompt).toContain('Earlier research.');
    return 'Research was reviewed.';
  });
  expect(result.covers).toBe(2);
});

function compactionRun(kit: AgentKit, fixed = 0) {
  const question = { deals: [], model: 'standard' } as unknown as AgentQuestion;
  const run = new AgentRun(kit, question, {} as Run, { width: 8, searchPage: 25, chars: 187_500, limit: 375_000 });
  const full: Turn['full'] = (_history, research = run.ledger.numbered()) => 'c'.repeat(fixed * 3) + research;
  const turn: Turn = {
    compact: true, full, files: [], preparation: prepareSources([]), listing: '', turnLine: '', docLine: () => '',
    system: '', native: '', specs: [], keys: [], shape: '', unusable: () => false,
  };
  const fitRequest = () => new KeptConversation(run, () => 125_000).fit(turn, '');
  return { run, full, fitRequest, turn };
}

test.each([7_000, 40_000])('compacts older research with a 90k newest result and %i fixed tokens', async (fixed) => {
  const kit = {
    inputLimit: () => 180_000,
    askJson: async () => ({ summary: 'Earlier evidence was reviewed.' }),
    records: () => [],
  } as unknown as AgentKit;
  const { run, full, fitRequest } = compactionRun(kit, fixed);
  const old = run.ledger.add('search findings', 'a'.repeat(135_000));
  const newest = run.ledger.add('search all', 'b'.repeat(270_000));
  expect(Buffer.byteLength(full(true))).toBeGreaterThan(125_000 * 3);
  expect(Buffer.byteLength(full(true))).toBeLessThan(180_000 * 3);

  await fitRequest();

  expect(run.ledger.numbered()).toContain('Earlier evidence was reviewed.');
  expect(run.ledger.numbered()).toContain(newest.text);
  expect(run.ledger.numbered()).not.toContain(old.text);
  expect(run.ledger.entries[0]).toBe(old);
  expect(Buffer.byteLength(full(true)) / 3).toBeLessThan(fixed + 91_000);
});

test('keeps the first fitting checkpoint when further summarizing expands it past the limit', async () => {
  let summaries = 0;
  const kit = {
    inputLimit: () => 180_000,
    summaryTier: async () => ({ model: 'standard', limit: 180_000 }),
    askJson: async () => ({ summary: 'x'.repeat(++summaries === 1 ? 72_000 : 270_000) }),
    records: () => [],
  } as unknown as AgentKit;
  const { run, full, fitRequest } = compactionRun(kit);
  run.ledger.add('search documents', 'a'.repeat(240_000));
  run.ledger.add('search findings', 'b'.repeat(90_000));
  run.ledger.add('search all', 'c'.repeat(270_000));

  await fitRequest();

  expect(summaries).toBe(2);
  expect(run.ledger.checkpoint?.covers).toBe(1);
  expect(Buffer.byteLength(full(true))).toBeLessThan(180_000 * 3);
});

test('keeps the compaction failure itself when a refused request cannot be shortened', async () => {
  const kit = {
    inputLimit: () => 180_000,
    summaryTier: async () => ({ model: 'standard', limit: 180_000 }),
    askJson: async () => {
      throw Object.assign(new Error('summary service refused'), { code: 'EACCES' });
    },
    records: () => [],
  } as unknown as AgentKit;
  const { run, full } = compactionRun(kit);
  run.ledger.add('search documents', 'a'.repeat(1_000));
  run.ledger.add('search findings', 'b'.repeat(1_000));
  const turn = { compact: true, full, files: [], preparation: prepareSources([]), system: '' } as unknown as Turn;
  const notes: string[] = [];
  installErrorNotes((note) => notes.push(`${note.what}: ${note.text}`));
  try {
    await expect(new KeptConversation(run, () => 125_000).refused(turn, '', new Error('request too long')))
      .rejects.toThrow('Could not shorten the refused request');
  } finally {
    installErrorNotes(undefined);
  }
  expect(notes.join('\n')).toContain('shortening a refused chat request:');
  expect(notes.join('\n')).toContain('summary service refused');
});

test('summarizes a chat that fit on the first turn once a later read leaves it no room', async () => {
  let asked = 0;
  const kit = {
    inputLimit: () => 180_000,
    serverCompaction: true,
    models: async () => ({ fast: 'fast' }),
    askJson: async () => { asked += 1; return { summary: 'Earlier chat.' }; },
    records: () => [],
  } as unknown as AgentKit;
  const chat = Array.from({ length: 80 }, (_, i) => ({
    role: i % 2 ? ('ai' as const) : ('me' as const), text: `${'Clause detail about the facility. '.repeat(80)}${i}`,
  }));
  const { run, turn } = compactionRun(kit, 0);
  (run.question as { earlier?: typeof chat }).earlier = chat;
  const conversation = new KeptConversation(run, () => 180_000);
  await conversation.fit(turn, '');
  expect(asked).toBe(0);
  const big: Turn = { ...turn, full: () => 'c'.repeat(150_000 * 3) };
  await conversation.fit(big, '');
  expect(asked).toBeGreaterThan(0);
});

test('on a server-compaction route does not summarize a chat below the compaction share that still fits', async () => {
  let asked = 0;
  const kit = {
    inputLimit: () => 100_000,
    serverCompaction: true,
    models: async () => ({ fast: 'fast' }),
    askJson: async () => { asked += 1; return { summary: 'Earlier chat.' }; },
    records: () => [],
  } as unknown as AgentKit;
  // about 45,000 tokens of chat: under the share (80,000) and, with 40,000 of instructions, under the limit
  const chat = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? ('ai' as const) : ('me' as const), text: `${'Clause detail about the facility. '.repeat(100)}${i}`,
  }));
  const { run, turn } = compactionRun(kit, 40_000);
  (run.question as { earlier?: typeof chat }).earlier = chat;
  const tokens = estimateTokens(answerHistory(chat));
  expect(tokens).toBeGreaterThan(40_000);
  expect(tokens).toBeLessThan(60_000);
  await new KeptConversation(run, () => 100_000).fit(turn, '');
  expect(asked).toBe(0);
});

describe.each([
  ['the last exchange is the oversized one', ['small?', 'ok', 'big', 'big']],
  ['one message is oversized', ['big']],
])('a chat where %s', (_name, shape) => {
  it('is summarized whole, with the checkpoint kept up to the question', async () => {
    const kit = {
      inputLimit: () => 60_000,
      serverCompaction: true,
      models: async () => ({ fast: 'fast' }),
      askJson: async () => ({ summary: 'Earlier chat.' }),
      records: () => [],
    } as unknown as AgentKit;
    const huge = 'Clause detail about the facility. '.repeat(5_000);
    const chat = shape.map((text, i) => ({
      role: i % 2 ? ('ai' as const) : ('me' as const), text: text === 'big' ? huge : text, id: `m${i}`,
    }));
    const { run, turn } = compactionRun(kit, 0);
    Object.assign(run.question, { earlier: chat, asked: 'now' });
    const conversation = new KeptConversation(run, () => 60_000);
    await conversation.fit(turn, '');
    expect(conversation.checkpoint()?.upTo).toBe('now');
    expect(conversation.checkpoint()?.text).toContain('Earlier chat.');
  });
});

test('summarizes a summary that is itself too large for the request, until it is smaller', async () => {
  let asked = 0;
  const kit = {
    inputLimit: () => 60_000,
    serverCompaction: true,
    models: async () => ({ fast: 'fast' }),
    askJson: async () => { asked += 1; return { summary: asked === 1 ? 'S'.repeat(300_000) : 'Short.' }; },
    records: () => [],
  } as unknown as AgentKit;
  const huge = 'Clause detail about the facility. '.repeat(5_000);
  const { run, turn } = compactionRun(kit, 0);
  Object.assign(run.question, { earlier: [{ role: 'me', text: huge, id: 'm0' }], asked: 'now' });
  const conversation = new KeptConversation(run, () => 60_000);
  await conversation.fit(turn, '');
  expect(conversation.checkpoint()?.text.length).toBeLessThan(10_000);
  expect(asked).toBeGreaterThan(1);
});

test('splits a long text between characters, never inside a surrogate pair', async () => {
  const prompts: string[] = [];
  const text = `${'a'.repeat(4_999)}😀${'b'.repeat(5_000)}`;
  expect(text.charCodeAt(Math.floor(text.length / 2)) >= 0xdc00).toBe(true);
  await summarizePart(text, 3_000, async (prompt) => { prompts.push(prompt); return 'S'; }, 0);
  expect(prompts.length).toBeGreaterThan(1);
  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
  expect(prompts.some((prompt) => lone.test(prompt))).toBe(false);
  expect(prompts.join('')).toContain('😀');
});
