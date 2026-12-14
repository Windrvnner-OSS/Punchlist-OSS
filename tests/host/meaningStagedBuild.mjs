import { rolldown } from 'rolldown';
import { buildCli } from '../../scripts/cli-build.mjs';

// Runs outside the child-ownership guard: importing Vite there makes Vite run `net use` on Windows (#95).
const [program, runner] = process.argv.slice(2);
await buildCli(program, { realModel: false, models: {} });
const bundle = await rolldown({
  input: 'tests/host/meaningStagedWorker.ts',
  external: [/^node:/, '@huggingface/transformers'],
});
try {
  await bundle.write({ file: runner, format: 'esm' });
} finally {
  await bundle.close();
}
