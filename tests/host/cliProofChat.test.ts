// @vitest-environment node
// The proof (#1739), conversations: asking with a file, reading chats, and what an answer can do for a question.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { waitedTestTimeout } from '../deadlines';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { pdf, put } from '../e2e/kit';
import { qaWorkbook } from '../cli/proof/workbook';
import { processTimeout } from './hostLifecycleHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-chat-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, waitedTestTimeout);

office('an answer is checked, used for a question and its suggestion is checked and dismissed', async () => {
  pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_UNHANDLED: path.join(root, 'unhandled.jsonl') });
  await startTeam(pc, root, writeDataRoom(root));
  const { file } = await qaWorkbook(root, 6);
  const preview = done(await pc.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  const [question] = done(await pc.json('questions', '--deal', '1')).items;

  const asked = done(await pc.json('ask', '--message', 'What is the lock-up?', '--deal', '1'));
  expect(asked.suggestions).toEqual([expect.objectContaining({ questionId: question.id })]);
  const key = asked.chat.key;
  expect(done(await pc.json('chats', '--text', 'lock', '--deal', '1')).total).toBe(1);
  const chat = done(await pc.json('chats', '1', '--deal', '1'));
  expect(chat.messages).toHaveLength(2);
  expect(chat.suggestions).toBeDefined();

  const checked = done(await pc.json('check', 'suggestions', '--conversation', key, '--answer-id', asked.messageId,
    '--question-id', question.id));
  expect(checked).toMatchObject({ verdict: 'partly' });
  const verdict = done(await pc.json('check', 'answers', '--question', question.text, '--answer', asked.text,
    '--deal', '1'));
  expect(verdict).toMatchObject({ verdict: 'partly' });
  done(await pc.json('use', 'answers', '--question-id', question.id, '--text', asked.text,
    '--sources', JSON.stringify(asked.sources), '--deal', '1'));
  const used = done(await pc.json('questions', '--deal',
    '1')).items.find((row: { id: string }) => row.id === question.id);
  expect(used).toMatchObject({
    response: ['The lock-up is 1.25x in the agreement.', { cite: 1, before: ' ' }],
    provenance: { sources: asked.sources },
  });
  expect(done(await pc.json('suggestions', '--conversation', key))).toBeDefined();
  done(await pc.json('dismiss', 'suggestions', '--conversation', key, '--answer-id', asked.messageId,
    '--question-id', question.id));

  // a file is attached to a question on its own, then sent with the next ask
  put(root, 'Memo.pdf', pdf('side memo', 1));
  const attached = done(await pc.json('attach', 'files', '-f', path.join(root, 'Memo.pdf'), '--deal', '1'));
  const again = done(await pc.json('ask', '--message', 'What does the memo say?', '--attachments',
    JSON.stringify([attached]),
    '--deal', '1'));
  expect(again.state).toBe('done');
}, processTimeout * 3);
