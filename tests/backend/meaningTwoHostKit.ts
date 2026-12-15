import path from 'node:path';
import { type TestContext, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { Store } from '../../src/app/store';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { run } from '../../src/cli/main';
import { POSITIONALS } from '../../src/cli/positionals';
import { ok } from '../../src/domain/result';
import { hostServices } from '../../src/host/runtime';
import { MemoryLocal } from '../adapters/local';
import { documentJournal } from '../../src/backend/documentJournal';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { composeBackend } from '../../src/backend/compose';
import { openMeaningIndex } from '../../src/backend/meaningIndex';
import { MeaningShare } from '../../src/backend/meaningShare';
import { meaningModelSpec } from '../../src/backend/meaningModels';
import type { MeaningEncoder } from '../../src/backend/meaningSearch';
import { StandInService } from '../../src/backend/service';

const model = 'medium';

function setup(root: string, pc: string, shared: string, user: string) {
  const localPath = path.join(root, pc);
  const { dimensions } = meaningModelSpec(model);
  const encode = vi.fn<MeaningEncoder['encode']>(async (_model, _kind, texts) => {
    const rows = new Float32Array(dimensions * texts.length);
    for (let offset = 0; offset < rows.length; offset += dimensions) rows[offset] = 1;
    return rows;
  });
  const meaning = openMeaningIndex({
    localPath, model, shared: () => new MeaningShare(shared, model, '0123456789abcdef', dimensions),
    encoder: { encode, dispose: async () => {} }, retry: { retries: 0 },
  });
  const backend = composeBackend({
    sharedPath: shared, localPath, workPath: path.join(root, 'work', pc), label: pc,
    user: () => user, service: new StandInService(() => '', user), meaning, settleMs: 0,
  });
  const windows = () => encode.mock.calls.flatMap(([, kind, texts]) => kind === 'passage' ? texts : []);
  return { backend, root, localPath, encode, windows };
}

function commandLine(peer: ReturnType<typeof setup>) {
  const store = new Store({ ...hostServices(peer.backend), local: new MemoryLocal() });
  const catalog = createCatalogSession(store);
  const command = async (...argv: string[]) => {
    let output = '';
    const status = await run({
      argv: [...argv, '--deal', '1', '--format', 'json'],
      home: peer.root, rows: TYPED_NAMES, positionals: POSITIONALS, descriptions: catalog.describe(), pageSize: 25,
      io: {
        stdin: process.stdin,
        stdout: { write: (line) => { output += line; } },
        stderr: { write: (line) => { output += line; } },
      },
      connect: async () => ok({
        ...catalog,
        stageFile: async () => { throw new Error('Unexpected file upload'); },
      }),
    });
    return { status, body: JSON.parse(output) };
  };
  return {
    store, catalog, command,
    close: () => {
      catalog.dispose();
      store.dispose();
    },
  };
}

export async function openMeaningPc(test: TestContext, root: string, pc: string, shared: string, user = 'analyst') {
  const peer = setup(root, pc, shared, user);
  const cli = commandLine(peer);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    cli.close();
    await peer.backend.close();
  };
  test.onTestFinished(close);
  await cli.store.boot();
  return { ...peer, ...cli, close };
}

export type MeaningPc = Awaited<ReturnType<typeof openMeaningPc>>;

export function peerDocumentJournal(pc: MeaningPc, shared: string) {
  return documentJournal({
    shared: nodeFolder(shared), local: nodeFolder(pc.localPath),
    installId: pc.backend.installId, clock: () => new Date().toISOString(),
  });
}
