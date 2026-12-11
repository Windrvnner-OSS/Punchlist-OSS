// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

import { checkMeaningModels, verifySmokeStaging } from '../../scripts/check-meaning-models.mjs';
import { releaseUrl } from '../../scripts/fetch-meaning-models.mjs';

const files = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx'];
const models = ['medium', 'small'];

function stage() {
  const root = mkdtempSync(join(tmpdir(), 'meaning models '));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const sums = models.flatMap((model) => {
    mkdirSync(join(root, model, 'onnx'), { recursive: true });
    return [...files, 'LICENSE'].map((file) => {
      const relative = model + '/' + file;
      mkdirSync(dirname(join(root, relative)), { recursive: true });
      writeFileSync(join(root, relative), relative);
      return createHash('sha256').update(relative).digest('hex') + '  ' + relative;
    });
  });
  writeFileSync(join(root, 'SHA256SUMS'), sums.join('\n') + '\n');
  return root;
}

const verify = (root: string) => checkMeaningModels(root, { manifest: join(root, 'SHA256SUMS') });

it('accepts a complete payload', async () => {
  await expect(verify(stage())).resolves.toBeUndefined();
});

it.each(['medium/onnx/model_quantized.onnx', 'small/tokenizer.json', 'medium/config.json', 'small/LICENSE'])(
  'rejects missing %s', async (file) => {
    const root = stage();
    rmSync(join(root, file));
    await expect(verify(root)).rejects.toThrow(file);
  },
);

it.each(['medium/tokenizer_config.json', 'small/extra.onnx', 'medium/LICENSE'])(
  'rejects changed or extra %s', async (file) => {
    const root = stage();
    writeFileSync(join(root, file), 'different');
    await expect(verify(root)).rejects.toThrow(file);
  },
);

it('skips staged inference only when neither bundle has been staged', async () => {
  const root = stage();
  for (const model of models) rmSync(join(root, model), { recursive: true });
  expect(await verifySmokeStaging(root)).toBe(false);
  mkdirSync(join(root, 'small'));
  await expect(verifySmokeStaging(root, { manifest: join(root, 'SHA256SUMS') })).rejects.toThrow('medium/config.json');
});

it('requires and accepts complete staging before staged inference', async () => {
  const root = stage();
  expect(await verifySmokeStaging(root, { manifest: join(root, 'SHA256SUMS') })).toBe(true);
});

it('runs offline relevance only in the manual Windows lane after the build bundles and verifies the models', () => {
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  const [, afterLane = ''] = workflow.split('\n  meaning-models:\n');
  const [lane] = afterLane.split(/\n  [\w-]+:\n/, 1);
  expect(workflow).toMatch(/^  workflow_dispatch:$/m);
  expect(lane).toContain("    if: github.event_name == 'workflow_dispatch'");
  expect(lane).toContain('    runs-on: windows-latest');
  expect(releaseUrl).toMatch(/\/releases\/download\/Meaning-Models-\d+\/meaning-models\.zip$/);
  const readme = readFileSync('vendor/meaning-models/README.md', 'utf8');
  expect(readme).toContain(releaseUrl);
  expect(lane).toMatch(/npm run cli:build[\s\S]*npm run models:verify/);
  const smoke = 'node --require ./tests/processChildGuard.cjs tests/host/meaningStaged.spec.mjs';
  expect(lane.split('npm run models:verify')[1]).toContain(smoke);
  expect(lane.split(smoke)[1]).toContain('\n      - name: Test offline meaning relevance');
  expect(lane).toContain([
    '      - name: Test offline meaning relevance',
    '        env:',
    "          PUNCHLIST_MEANING_RELEVANCE: '1'",
    '        run: npx vitest run tests/backend/searchRelevance/meaningReal.test.ts',
  ].join('\n'));
  expect(workflow.match(/PUNCHLIST_MEANING_RELEVANCE:/g)).toHaveLength(1);
});

it('keeps the relevance benchmark in the list of release-only tests', async () => {
  const { releaseTests } = await import('../../scripts/vitest-files.mjs');
  expect(releaseTests).toContain('tests/backend/searchRelevance/meaningReal.test.ts');
});

it('fails smoke verification for a payload extracted into the wrong directory', async () => {
  const root = stage();
  for (const model of models) rmSync(join(root, model), { recursive: true });
  writeFileSync(join(root, 'model_quantized.onnx'), 'misplaced');
  await expect(verifySmokeStaging(root, { manifest: join(root, 'SHA256SUMS') }))
    .rejects.toThrow('Unexpected model file: model_quantized.onnx');
});
