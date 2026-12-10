import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { rolldown } from 'rolldown';
import { checkMeaningModels, verifySmokeStaging } from '../../scripts/check-meaning-models.mjs';
import { buildCli } from '../../scripts/cli-build.mjs';

async function launch(models) {
  await checkMeaningModels(models);
  mkdirSync('out', { recursive: true });
  const scratch = mkdtempSync(resolve('out/meaning-staged-'));
  try {
    const program = join(scratch, 'dist-cli');
    await buildCli(program, { realModel: false, models: {} });
    const runner = join(scratch, 'runner.mjs');
    const bundle = await rolldown({
      input: 'tests/host/meaningStagedWorker.ts',
      external: [/^node:/, '@huggingface/transformers'],
    });
    try {
      await bundle.write({ file: runner, format: 'esm' });
    } finally {
      await bundle.close();
    }
    const bundled = join(program, 'meaning-models');
    execFileSync(process.execPath, [runner, bundled, program, scratch], {
      stdio: 'inherit', killSignal: 'SIGKILL', timeout: 180_000,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const models = resolve('vendor/meaning-models');
if (await verifySmokeStaging(models)) {
  await launch(models);
} else {
  console.log('Model smoke skipped because the models have not been downloaded (run npm run cli:build).');
}
