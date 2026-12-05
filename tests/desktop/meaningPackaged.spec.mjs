import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { rolldown } from 'rolldown';
import { checkMeaningModels, verifySmokeStaging } from '../../scripts/check-meaning-models.mjs';

function checkNativeRuntime(resources) {
  const modules = join(resources, 'app.asar.unpacked', 'node_modules');
  const binaries = join(modules, 'onnxruntime-node', 'bin');
  const files = readdirSync(binaries, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name)).sort();
  const cpu = join(binaries, 'napi-v6', 'win32', 'x64');
  assert.deepEqual(files, ['onnxruntime.dll', 'onnxruntime_binding.node'].map((file) => join(cpu, file)));
  for (const file of files) {
    const bytes = readFileSync(file);
    assert.equal(bytes.readUInt16LE(0), 0x5a4d, file);
    const header = bytes.readUInt32LE(0x3c);
    assert.equal(bytes.readUInt32LE(header), 0x4550, file);
    assert.equal(bytes.readUInt16LE(header + 4), 0x8664, file);
  }
}

async function launch(executable, mode) {
  const resources = join(dirname(executable), 'resources');
  await checkMeaningModels(join(resources, 'meaning-models'));
  checkNativeRuntime(resources);
  const scratch = mkdtempSync(join(tmpdir(), 'Punchlist meaning smoke '));
  try {
    const runner = join(scratch, 'runner.mjs');
    const bundle = await rolldown({
      input: 'tests/desktop/meaningPackagedWorker.ts',
      external: [/^node:/],
    });
    try {
      await bundle.write({ file: runner, format: 'esm' });
    } finally {
      await bundle.close();
    }
    execFileSync(executable, [runner, resources, scratch, mode], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: 'inherit',
      timeout: 180_000,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const executable = process.argv[2];
if (executable) {
  assert.equal(process.platform, 'win32');
  await launch(resolve(executable), 'both');
} else if (await verifySmokeStaging('vendor/meaning-models')) {
  assert.equal(process.platform, 'win32');
  execFileSync(process.execPath, ['node_modules/electron-builder/cli.js', '--win', '--x64', '--dir'], {
    stdio: 'inherit',
    timeout: 600_000,
  });
  const packaged = resolve('out/installer/win-unpacked/Punchlist.exe');
  console.log('Running offline meaning-model smoke in the packaged Windows worker.');
  try {
    await launch(packaged, 'small');
  } catch (cause) {
    throw new Error('Staged meaning-model smoke failed.', { cause });
  }
} else {
  console.log('Packaged-model smoke skipped because the weights were not staged.');
}
