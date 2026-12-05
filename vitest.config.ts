import { defineConfig, configDefaults } from 'vitest/config';
import preact from '@preact/preset-vite';
import path from 'node:path';
import { insideGate } from './scripts/gate-dir.mjs';
import { isAiCheck, isLive, liveExclude, releaseTests, testInclude } from './scripts/vitest-files.mjs';
import { RunningTestFiles } from './scripts/vitest-running-files.ts';
import { TimedShards } from './scripts/vitest-shard.ts';
// check:all sets this folder so the run leaves a machine-readable result (scripts/gate-compare.mjs)
const gateDir = insideGate(process.env.PUNCHLIST_GATE_DIR);
// These scale cases miss their existing deadlines when they share the CPU with other test files (#95).
// The Windows alternate-user check builds a user profile, saturating the disk and starving other test files.
const serialFiles = [
  'tests/app/attachmentsRecovered.test.ts',
  'tests/app/checklistItems.test.ts',
  'tests/backend/check-agent-scale.test.ts',
  'tests/backend/checklistImportAi.test.ts',
  'tests/backend/cut-off.test.ts',
  'tests/backend/searchRelevance.test.ts', // ranks 2,000 questions, about 90 seconds on its own
  'tests/desktop/localSocket.test.ts',
];
// A real-disk test ran 6.9 s on a busy runner against vitest's 5 s default: tests and hooks get a deadline that load
// cannot reach (tests/scripts/testDeadlines.test.ts). A test that needs longer still passes its own.
const LOAD_PROOF_MS = 30_000;
export default defineConfig({ plugins: [preact()], test: { environment: 'jsdom',
  testTimeout: LOAD_PROOF_MS, hookTimeout: LOAD_PROOF_MS,
  ...(gateDir ? { cache: false, projects: [
    {
      extends: true,
      test: { name: 'parallel', include: testInclude, exclude: [...serialFiles, ...releaseTests] },
    },
    ...serialFiles.map((file, index) => ({
      extends: true as const,
      test: { name: path.basename(file, '.test.ts'), include: [file], sequence: { groupOrder: index + 1 } },
    })),
  ] } : { include: testInclude }),
  sequence: { sequencer: TimedShards },
  // the live tests and the AI check make paid calls: scripts/vitest-files.mjs says when they run
  exclude: [...configDefaults.exclude, ...liveExclude(process.env)],
  // and no other test sees a key the shell holds, unless the run asked for live calls or the AI check
  env: isLive(process.env) || isAiCheck(process.env) ? {} : { PUNCHLIST_AI_KEY: '' },
  ...(gateDir ? {
    reporters: [
      'default',
      ['json', { outputFile: path.join(gateDir, 'vitest.json') }],
      new RunningTestFiles(path.join(gateDir, 'vitest-running.txt')),
    ],
  } : {}),
} });
