import { defineConfig, configDefaults } from 'vitest/config';
import path from 'node:path';
import { insideGate } from './scripts/gate-dir.mjs';
import { excludedByEnv, isAiCheck, isLive, liveExclude, releaseTests, testInclude } from './scripts/vitest-files.mjs';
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
  'tests/backend/meaningIngest.test.ts', // ingests a 100,000-window CSV and checks a 1,000-document room
  'tests/backend/relationReadScale.test.ts', // 2,000 relation reads, about 30 seconds on its own
  'tests/backend/searchRelevance.test.ts', // ranks 2,000 questions, about 90 seconds on its own
  'tests/host/localSocket.test.ts',
];
export default defineConfig({ envDir: false, test: { environment: 'node',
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
  exclude: [...configDefaults.exclude, ...liveExclude(process.env), ...excludedByEnv(process.env)],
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
