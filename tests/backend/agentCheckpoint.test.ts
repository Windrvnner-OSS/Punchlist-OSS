import { expect, test } from 'vitest';
import { buildCheckpoint, modelSummary } from '../../src/backend/agentCheckpoint';
import { RunLedger } from '../../src/backend/agentLedger';
import { AgentRun } from '../../src/backend/agentRun';
import { KeptConversation, type Turn } from '../../src/backend/agentTalk';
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

test('tries the transcript upload again after a failed one, not once per run', async () => {
  const uploads: string[] = [];
  const kit = {
    inputLimit: () => 180_000,
    records: () => [],
    keepTranscript: async (text: string) => {
      uploads.push(text);
      if (uploads.length === 1) throw new Error('upload refused');
      return 'file_1';
    },
  } as unknown as AgentKit;
  const { run, turn } = compactionRun(kit);
  run.question.transcript = 'Person: What is the lock-up?';
  const talk = new KeptConversation(run, () => 125_000);
  installErrorNotes(() => undefined);
  try {
    await talk.fit(turn, '', true);
    await talk.fit(turn, '', true);
  } finally {
    installErrorNotes(undefined);
  }
  expect(uploads).toHaveLength(2);
});

test('uploads the conversation transcript again, once, when the service says it no longer has it (#411)', async () => {
  const missing = Object.assign(new Error('File file_old not found.'), { status: 404, northCode: 'FILE_NOT_FOUND' });
  const uploads: string[] = [];
  const dropped: string[] = [];
  const sent: string[][] = [];
  const kit = {
    inputLimit: () => 180_000,
    records: () => [],
    keepTranscript: async (text: string) => {
      uploads.push(text);
      return uploads.length === 1 ? 'file_old' : 'file_new';
    },
    drop: async (id: string) => { dropped.push(id); },
    talk: async (input: { files?: string[] }) => {
      sent.push(input.files ?? []);
      if (input.files?.includes('file_old')) throw missing;
      return { reply: { text: 'ok' }, conversation: 'c1', tokens: 10 };
    },
  } as unknown as AgentKit;
  const { run, turn } = compactionRun(kit);
  run.question.transcript = 'Person: What is the lock-up?';
  const talk = new KeptConversation(run, () => 125_000);
  await expect(talk.ask({ ...turn, compact: false })).resolves.toEqual({ text: 'ok' });
  expect(uploads).toEqual(['Person: What is the lock-up?', 'Person: What is the lock-up?']);
  expect(sent.map((files) => files.at(-1))).toEqual(['file_old', 'file_new']);
  expect(dropped).toEqual(['file_old']);
});

test('raises the original error when the transcript is lost and the text to upload again is gone (#411)', async () => {
  const missing = Object.assign(new Error('File file_old not found.'), { status: 404, northCode: 'FILE_NOT_FOUND' });
  const kit = {
    inputLimit: () => 180_000,
    records: () => [],
    talk: async () => { throw missing; },
  } as unknown as AgentKit;
  const { run, turn } = compactionRun(kit);
  const talk = new KeptConversation(run, () => 125_000);
  await expect(talk.ask({ ...turn, compact: false })).rejects.toBe(missing);
});
