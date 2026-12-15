// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { runChild } from '../processChild';
import { startChildAwaitingMessage } from '../childMessage';
import { mkdir, mkdtemp, stat, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, onTestFinished, vi } from 'vitest';
// @ts-expect-error The builder is a standalone JavaScript script.
import { buildCli } from '../../scripts/cli-build.mjs';
import { startMeaningWorker } from '../../src/host/meaningWorkerClient';
import { composeBackend } from '../../src/backend/compose';
import { resultValue } from '../../src/domain/result';
import { pdf } from '../backend/docsKit';
import { fixture, processTimeout, seed } from './hostLifecycleHarness';

test('the CLI emits a Node worker beside the host that reports missing model files', async () => {
  await mkdir('out', { recursive: true });
  const root = await mkdtemp(path.resolve('out/punchlist-built-meaning-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const program = path.join(root, 'dist-cli');
  await buildCli(program, { realModel: false });
  expect((await stat(path.join(program, 'host.mjs'))).isFile()).toBe(true);
  const workerPath = path.join(program, 'meaning-worker.mjs');
  expect((await stat(workerPath)).isFile()).toBe(true);
  const modelPath = path.join(root, 'vendor', 'meaning-models');
  const medium = path.join(modelPath, 'medium');
  await mkdir(path.join(medium, 'onnx'), { recursive: true });
  // The worker checks these in parallel. Leave only config.json absent so its diagnostic is deterministic.
  for (const file of ['tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']) {
    await writeFile(path.join(medium, file), '');
  }
  const search = startMeaningWorker({
    workerPath,
    localPath: path.join(root, 'local'),
    modelPath,
    model: 'medium',
    retries: 0,
  });
  try {
    const ranking = await search.rank('deal', 'credit', ['d1']);
    expect(ranking).toMatchObject({
      result: {
        ok: false,
        error: { message: expect.stringMatching(/^The medium meaning search model files are missing\.: ENOENT:/) },
      },
      status: { serving: null, indexed: 0, total: 1, unembedded: 1 },
    });
    if (!ranking.result.ok) {
      expect(ranking.result.error.message).toContain(path.join(modelPath, 'medium', 'config.json'));
    }
  } finally {
    await search.close();
  }
}, processTimeout);

test('the built CLI ranks documents by keyword when the local meaning model is missing', async () => {
  // Keep the built Node program and its external dependencies in the same tree.
  await mkdir('out', { recursive: true });
  const root = await mkdtemp(path.resolve('out/cli-meaning-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const program = path.join(root, 'dist-cli');
  await buildCli(program, { realModel: false });
  const options = fixture();
  const { dealId } = await seed(options);
  const backend = composeBackend(options.backendOptions(options.folder));
  const { docId } = resultValue(await backend.docs.attach(dealId, {
    name: 'Agreement.pdf', bytes: pdf('The credit agreement', 1),
  }).finally(() => backend.close()));
  const home = { ...process.env, APPDATA: options.home, LOCALAPPDATA: options.home, PUNCHLIST_HOME: options.home };
  const { child: host, message } = startChildAwaitingMessage({
    name: 'the built meaning host', kind: 'fork', file: path.join(program, 'host.mjs'), args: [options.home, ''],
    options: { cwd: root, env: home, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [] },
  }, 'The built host stopped before issuing its boot reply.');
  try {
    const ready = await message;
    expect(ready, JSON.stringify(ready)).toMatchObject({ kind: 'hello' });
    const result = await runChild({
      name: 'the built CLI meaning search', file: process.execPath,
      args: [path.join(program, 'punchlist.mjs'), 'docs', '--deal', dealId, '--query', 'credit', '--format', 'json'],
      options: { env: home, cwd: root },
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      command: 'docs',
      deal: { id: dealId },
      data: {
        items: [{ docId, name: 'Agreement.pdf', folder: 'Attachments', rank: 1 }],
        page: 1,
        pages: 1,
        total: 1,
        meaningIndex: null,
      },
    });
  } finally {
    await host.stop('provider-host', 'the built meaning host to drain');
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
