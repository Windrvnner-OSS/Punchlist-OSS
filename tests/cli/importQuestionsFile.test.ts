// @vitest-environment node
// `import questions -f <file>` documented in docs/development.md: the program stages the file and the host reads it.
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { describeCatalog } from '../../src/app/catalog';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { dealQuestions } from '../../src/app/state';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { run, type CatalogClient } from '../../src/cli/main';
import { POSITIONALS } from '../../src/cli/positionals';
import { ok, type Result } from '../../src/domain/result';
import { largeDeal, make, QUESTIONS } from '../app/dealKit';

test('import questions -f reads the staged file on the host and imports it after approval', async () => {
  const made = make();
  const dealId = await largeDeal(made);
  const questions = dealQuestions(made.store.get(), dealId);
  const lines = questions.map(({ n, text }) => `${n},"${text}",Counsel,Sent.`);
  const home = mkdtempSync(path.join(tmpdir(), 'cli-qa-'));
  const file = path.join(home, 'QA.csv');
  writeFileSync(file, ['No.,Question,Submitted by,Response', ...lines].join('\n'));
  const peer = createCatalogSession(made.store);
  const files = new Map<string, { name: string; bytes: Uint8Array }>();
  const client: CatalogClient = {
    async dispatch(request) {
      const take = (grant: string): Result<{ name: string; arrayBuffer(): Promise<ArrayBuffer> }> => {
        const held = files.get(grant);
        const bytes = held?.bytes ?? new Uint8Array();
        return ok({ name: held?.name ?? '', arrayBuffer: async () => bytes.slice().buffer });
      };
      return peer.dispatch(request, take);
    },
    async stageFile({ name, bytes }) {
      files.set('grant_1', { name, bytes });
      return ok({ fileGrant: 'grant_1' });
    },
    confirm: (receipt, answer) => peer.confirm(receipt, answer),
  };
  const stdin = Object.assign(new PassThrough(), { isTTY: false, setRawMode: () => stdin });
  const out: string[] = [];
  const stdout = new PassThrough().on('data', (chunk) => out.push(String(chunk)));
  const err: string[] = [];
  const stderr = new PassThrough().on('data', (chunk) => err.push(String(chunk)));
  const go = (...argv: string[]) => run({
    argv, home, pageSize: 25, rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS,
    io: { stdin, stdout, stderr }, connect: async () => ok(client),
  });
  const previewCode = await go('import', 'questions', '--deal', dealId, '-f', file, '--preview', '--format', 'json');
  expect([previewCode, err.join('')]).toEqual([0, '']);
  expect(files.size).toBe(1);
  const previewId = JSON.parse(out.join('')).data.previewId;
  out.length = 0;
  // the preview's own identity is what the apply is bound to: it must be accepted for the same file
  expect(await go('import', 'questions', '--deal', dealId, '-f', file, '--preview-id', previewId)).toBe(3);
  out.length = 0;
  expect(await go('import', 'questions', '--deal', dealId, '-f', file)).toBe(3);     // waits for approval
  const receipt = /"receipt": "([^"]+)"/.exec(out.join(''))?.[1] ?? '';
  expect(receipt).not.toBe('');
  expect(dealQuestions(made.store.get(), dealId).some(({ response }) => response === 'Sent.')).toBe(false);
  expect(await go('--approve', receipt)).toBe(0);
  const sent = dealQuestions(made.store.get(), dealId).filter(({ response }) => response === 'Sent.');
  expect(sent).toHaveLength(QUESTIONS);
  peer.dispose();
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
