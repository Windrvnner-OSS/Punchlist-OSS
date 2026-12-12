// @vitest-environment node
// The proof (#1739), conversations: asking with a file, reading chats, and what an answer can do for a question.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { pdf, put } from '../e2e/kit';
import { importQaCsv } from '../cli/proof/qaCsv';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { processTimeout } from './hostLifecycleHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
let pc: Pc;
let question: { id: string; text: string };
beforeAll(async () => {
  if (!hasHostOffice) return;
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-chat-'));
  await seedChatDeal();
}, processTimeout);
afterAll(async () => {
  if (!root) return;
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

async function seedChatDeal() {
  pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_UNHANDLED: path.join(root, 'unhandled.jsonl') });
  await startTeam(pc, root, writeDataRoom(root));
  const prompt = 'What is the distribution lock-up in the credit agreement?';
  const texts = portfolioQuestions();
  const closed = texts.slice(1).map((text, index) => [String(index + 2), text, 'closed']);
  await importQaCsv(pc, root, [['No.', 'Question', 'Status'], ['1', prompt, 'open'], ...closed]);
  const list = done(await pc.json('questions', '--deal', '1'));
  expect(list.total).toBe(texts.length);
  [question] = list.items;
  expect(question).toMatchObject({ text: prompt, response: '', status: 'open' });
}

office('an answer is checked, used for a question and its suggestion is checked and dismissed', async () => {
  const asked = done(await pc.json('ask', '--message', 'What is the lock-up?', '--deal', '1'));
  const answer = 'The lock-up is 1.25x in the agreement. [^1]';
  expect(asked.text).toBe(answer);
  const key = asked.chat.key;
  const suggestion = {
    answerId: asked.messageId, questionId: question.id, question: question.id, conversation: key,
    text: question.text, visible: true, putAway: false,
  };
  const read = async () => done(await pc.json('suggestions', '--conversation', key));
  expect(asked.suggestions).toEqual([expect.objectContaining(suggestion)]);
  expect(done(await pc.json('chats', '--text', 'lock', '--deal', '1')).total).toBe(1);
  const chat = done(await pc.json('chats', '1', '--deal', '1'));
  expect(chat.messages).toHaveLength(2);
  expect(chat.messages[1]).toMatchObject({ id: asked.messageId, text: answer });
  expect(chat.suggestions).toEqual({ [asked.messageId]: [expect.objectContaining(suggestion)] });
  expect(await read()).toEqual(chat.suggestions);

  const checked = done(await pc.json('check', 'suggestions', '--conversation', key, '--answer-id', asked.messageId,
    '--question-id', question.id));
  expect(checked).toMatchObject({ verdict: 'partly', why: 'It gives the ratio only.' });
  const verdict = done(await pc.json('check', 'answers', '--question', question.text, '--answer', asked.text,
    '--deal', '1'));
  expect(verdict).toMatchObject({ verdict: 'partly' });
  done(await pc.json('use', 'answers', '--question-id', question.id, '--text', asked.text,
    '--sources', JSON.stringify(asked.sources), '--deal', '1'));
  const questionNow = async () => done(await pc.json('questions', '--deal', '1')).items
    .find((row: { id: string }) => row.id === question.id);
  const used = await questionNow();
  expect(used).toMatchObject({
    id: question.id,
    text: question.text,
    response: ['The lock-up is 1.25x in the agreement.', { cite: 1, before: ' ' }],
    provenance: { sources: asked.sources },
  });
  const hidden = {
    ...suggestion, visible: false, status: 'open', proposed: true,
    verdict: { verdict: 'partly', why: 'It gives the ratio only.' },
  };
  expect(await read()).toEqual({ [asked.messageId]: [expect.objectContaining(hidden)] });
  done(await pc.json('dismiss', 'suggestions', '--conversation', key, '--answer-id', asked.messageId,
    '--question-id', question.id));
  const dismissed = { [asked.messageId]: [expect.objectContaining({ ...hidden, putAway: true })] };
  expect(await read()).toEqual(dismissed);
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
  const login = await pc.run(['login'], 'sk-proof\n');
  expect(login.code, login.stdout + login.stderr).toBe(0);
  expect(await questionNow()).toEqual(used);
  expect(await read()).toEqual(dismissed);
}, processTimeout);

office('an attached file is sent with the next ask', async () => {
  // a file is attached to a question on its own, then sent with the next ask
  put(root, 'Memo.pdf', pdf('side memo', 1));
  const attached = done(await pc.json('attach', 'files', '-f', path.join(root, 'Memo.pdf'), '--deal', '1'));
  const again = done(await pc.json('ask', '--message', 'What does the memo say?', '--attachments',
    JSON.stringify([attached]),
    '--deal', '1'));
  expect(again.state).toBe('done');
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
