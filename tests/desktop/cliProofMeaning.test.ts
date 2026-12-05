// @vitest-environment node
// The proof (#1739), meaning search: the built program ranks documents by meaning on this PC, as the app does.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { processTimeout } from './hostLifecycleHarness';

// The models ship in the installer; a checkout without them skips this proof (vendor/meaning-models/README.md).
const models = test.skipIf(!existsSync(path.resolve('vendor/meaning-models/medium/onnx/model_quantized.onnx')));
let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram(true);
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-meaning-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

models('the program serves the medium model and ranks documents by meaning', async () => {
  pc = profile(program.file, path.join(root, 'pc'), {});
  await startTeam(pc, root, writeDataRoom(root));
  const ranked = await until('the meaning index to serve', () => pc.json('docs', '--query', 'lock-up', '--deal', '1'),
    (r) => r.body?.data?.meaningIndex?.serving === 'medium' && r.body.data.meaningIndex.unembedded === 0);
  const data = done(ranked);
  expect(data.meaningIndex).toMatchObject({ serving: 'medium', unembedded: 0 });
  expect(data.items[0].name).toMatch(/Credit Agreement|Term sheet/);
}, processTimeout * 3);
