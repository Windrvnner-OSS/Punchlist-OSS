// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

import { checkMeaningModels, verifySmokeStaging } from '../../scripts/check-meaning-models.mjs';

const files = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx'];
const models = ['medium', 'small'];

function stage() {
  const root = mkdtempSync(join(tmpdir(), 'meaning models '));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const sums = models.flatMap((model) => {
    mkdirSync(join(root, model, 'onnx'), { recursive: true });
    writeFileSync(join(root, model, 'LICENSE'), 'License text');
    return files.map((file) => {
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

it.each(['medium/tokenizer_config.json', 'small/extra.onnx'])('rejects changed or extra %s', async (file) => {
  const root = stage();
  writeFileSync(join(root, file), 'different');
  await expect(verify(root)).rejects.toThrow(file);
});

it('verifies staged models before building the installer and ships only the staged payload', () => {
  const { scripts, build } = JSON.parse(readFileSync('package.json', 'utf8'));
  const stages = scripts.installer.split(' && ');
  expect(stages[0]).toBe('npm run installer:verify-models');
  expect(scripts['installer:verify-models']).toBe('node scripts/check-meaning-models.mjs vendor/meaning-models');
  expect(stages.at(-1)).toContain('electron-builder --win nsis --x64');
  expect(build.extraResources).toContainEqual({
    from: 'vendor/meaning-models', to: 'meaning-models', filter: ['**/*', '!README.md', '!SHA256SUMS'],
  });
  expect(build.asarUnpack).toEqual(expect.arrayContaining([
    'dist-desktop/meaning-worker.mjs', '**/node_modules/onnxruntime-node/**',
  ]));
  const pattern = build.files.find((item: string) => item.includes('!(onnxruntime.dll'));
  expect(pattern).toBe(
    '!**/node_modules/onnxruntime-node/bin/napi-v6/win32/x64/!(onnxruntime.dll|onnxruntime_binding.node)',
  );
});

it('excludes Sharp and its platform packages from the text-only installer', () => {
  const { build } = JSON.parse(readFileSync('package.json', 'utf8'));
  expect(build.files).toEqual(expect.arrayContaining(['!**/node_modules/sharp/**', '!**/node_modules/@img/**']));
  expect(build.files).toContain('!**/node_modules/onnxruntime-web/**');
  expect(build.files).toContain('!**/node_modules/@huggingface/transformers/**');
});

it('skips packaged inference only when neither bundle has been staged', async () => {
  const root = stage();
  for (const model of models) rmSync(join(root, model), { recursive: true });
  expect(await verifySmokeStaging(root)).toBe(false);
  mkdirSync(join(root, 'small'));
  await expect(verifySmokeStaging(root, { manifest: join(root, 'SHA256SUMS') })).rejects.toThrow('medium/config.json');
});

it('requires and accepts complete staging before packaged inference', async () => {
  const root = stage();
  expect(await verifySmokeStaging(root, { manifest: join(root, 'SHA256SUMS') })).toBe(true);
});

it('wires the smoke and pinned relevance benchmark into their Windows CI jobs', () => {
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  const [, windows, installer] = workflow.split(/\n  (?:desktop-windows|installer):\n/);
  expect(windows).toContain('node tests/desktop/meaningPackaged.spec.mjs');
  const release = installer.match(/gh release download ([\w.-]+) --pattern meaning-models\.zip/);
  expect(release?.[1]).toMatch(/^Meaning-Models-\d+$/);
  const readme = readFileSync('vendor/meaning-models/README.md', 'utf8');
  expect(readme).toContain(`/releases/download/${release?.[1]}/meaning-models.zip`);
  expect(installer).toMatch(/Expand-Archive[\s\S]*npm run installer[\s\S]*upload-artifact/);
  expect(workflow).toMatch(/^  workflow_dispatch:$/m);
  expect(installer).toContain("    if: github.event_name == 'workflow_dispatch'");
  const steps = installer.split(/\n      - /);
  const staged = steps.findIndex((step) => step.includes('Expand-Archive'));
  const relevanceRun = '        run: npx vitest run tests/backend/searchRelevance/meaningReal.test.ts';
  const relevance = steps.findIndex((step) => step.split('\n').includes(relevanceRun));
  const build = steps.findIndex((step) => step.trim() === 'run: npm run installer');
  expect(relevance, 'the benchmark runs after model staging').toBeGreaterThan(staged);
  expect(relevance, 'the benchmark runs before the installer builds').toBeLessThan(build);
  expect(steps[relevance]).toContain("\n        env:\n          PUNCHLIST_MEANING_RELEVANCE: '1'\n");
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
    .rejects.toThrow('Unexpected staged file: model_quantized.onnx');
});
