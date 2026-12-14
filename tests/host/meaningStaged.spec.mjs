import { runSync } from '../plainNodeSync.mjs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkMeaningModels, verifySmokeStaging } from '../../scripts/check-meaning-models.mjs';

async function launch(models) {
  await checkMeaningModels(models);
  mkdirSync('out', { recursive: true });
  const scratch = mkdtempSync(resolve('out/meaning-staged-'));
  try {
    const program = join(scratch, 'dist-cli');
    const runner = join(scratch, 'runner.mjs');
    const build = runSync(process.execPath, ['tests/host/meaningStagedBuild.mjs', program, runner], {
      stdio: 'inherit', timeout: 180_000,
    });
    if (build.error) throw build.error;
    if (build.status !== 0) throw new Error(`Staged model build failed: ${build.signal ?? build.status}`);
    const bundled = join(program, 'meaning-models');
    const result = runSync(process.execPath, [runner, bundled, program, scratch], {
      stdio: 'inherit', timeout: 180_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Staged model smoke failed: ${result.signal ?? result.status}`);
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
