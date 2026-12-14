import { defineConfig, configDefaults } from 'vitest/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { insideGate } from './scripts/gate-dir.mjs';
import { excludedByEnv, isAiCheck, isLive, liveExclude, releaseTests, testInclude } from './scripts/vitest-files.mjs';
import { RunningTestFiles } from './scripts/vitest-running-files.ts';
import { DurationSequencer, TimingsReporter } from 'vitest-shard-balancer';
// check:all sets this folder so the run leaves a machine-readable result (scripts/gate-compare.mjs)
const gateDir = insideGate(process.env.PUNCHLIST_GATE_DIR);
// These scale cases miss their existing deadlines when they share the CPU with other test files (#95).
// The Windows alternate-user check builds a user profile, saturating the disk and starving other test files.
const serialFiles = [
  'tests/app/attachmentsRecovered.test.ts',
  'tests/app/checklistItems.test.ts',
  'tests/app/checklistListRecords.test.ts',
  'tests/app/checklistItemsSearch.test.ts',
  'tests/app/deletedTwiceScale.test.ts', // a 30 s budget on 390 crossed deletes, about 34 s of work in all
  'tests/backend/check-agent-scale.test.ts',
  'tests/backend/checklistImportAi.test.ts',
  'tests/backend/checklistComparisonScale.test.ts',
  'tests/backend/checklistGapQuestions.test.ts',
  'tests/backend/checklistGapReplies.test.ts',
  'tests/backend/cut-off.test.ts',
  'tests/backend/meaningIngest.test.ts', // ingests a 100,000-window CSV and checks a 1,000-document room
  'tests/backend/quoteSendBackScale.test.ts', // its first 5 s stage sends 1,000 findings and misses it on a busy shard
  'tests/backend/searchRelevance.test.ts', // ranks 2,000 questions, about 90 seconds on its own
  'tests/host/localSocket.test.ts',
  // Each used 60% or more of its own deadline in a passing run, and timed out in others beside heavy files (#95).
  'tests/app/hostedChecklistScale.test.ts', // 208 tests of 5 s each, 84 s together; one took 4.3 s of its 5 s
  'tests/app/deletedTwice.test.ts',
  'tests/app/draftReplyKeptNotices.test.ts',
  'tests/backend/folderRead.test.ts',
  'tests/backend/unattendedDraftAll.test.ts',
  'tests/cli/openaiProvider.test.ts', // four provider proofs of 42 to 47 s against a 60 s deadline
  'tests/e2e/data-room-away-midway.test.ts', // 31 to 51 s against 60 s, by what ran beside it
  'tests/e2e/data-room-shut.test.ts',
  'tests/backend/folderLookPermissions.test.ts', // 78 to 161 s for 15 tests in CI; two hit the 60 s deadline
  'tests/host/cliProofMemoStop.test.ts', // a 6 s built-CLI proof waited 54 s for its memo command beside heavy files
  // The proof-stop Windows job hit simultaneous pipe-restriction timeouts during host startup.
  ...(process.platform === 'win32' ? [
    'tests/host/cliProofStopEvery.test.ts',
    'tests/host/cliProofStopHost.test.ts',
    'tests/host/cliProofStopKeeps.test.ts',
  ] : []),
];
// A CI shard also writes the blob its merge run reads. Asked for on the command line it would replace the reporters.
const shardBlob = (gateDir: string) => {
  if (!process.env.PUNCHLIST_SHARD_BLOB) return [];
  return [['blob', { outputFile: path.join('out/blob', `${path.basename(gateDir)}.json`) }] as const];
};
const deadlineHooksUrl = new URL('./tests/setup/deadlineHooks.ts', import.meta.url);
const deadlineHooks = fileURLToPath(deadlineHooksUrl).split(path.sep).join('/');
export default defineConfig({ plugins: [{
  name: 'punchlist-deadline-hooks',
  enforce: 'pre',
  resolveId(source, importer) {
    if (source === 'vitest' && importer !== deadlineHooks) return deadlineHooks;
  },
}], envDir: false, test: { environment: 'node', runner: './tests/setup/deadlineRunner.ts',
  // absolute, because the shard test runs this config from another folder
  execArgv: [
    '--require', path.join(import.meta.dirname, 'tests/processChildGuard.cjs'),
    ...(process.platform === 'win32'
      ? ['--require', path.join(import.meta.dirname, 'tests/setup/preloadVite.cjs')] : []),
  ],
  setupFiles: [
    path.join(import.meta.dirname, 'tests/setup/showFailedResult.ts'),
    path.join(import.meta.dirname, 'tests/setup/officeTransport.ts'),
    path.join(import.meta.dirname, 'tests/setup/windowsToolTransport.ts'),
  ],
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
  // CI shards are split by each file's recorded time; the timings file is renewed by a merge-reports run (#95)
  sequence: { sequencer: DurationSequencer },
  // the live tests and the AI check make paid calls: scripts/vitest-files.mjs says when they run
  exclude: [...configDefaults.exclude, ...liveExclude(process.env), ...excludedByEnv(process.env)],
  // and no other test sees a key the shell holds, unless the run asked for live calls or the AI check
  env: isLive(process.env) || isAiCheck(process.env) ? {} : { PUNCHLIST_AI_KEY: '' },
  ...(gateDir ? {
    reporters: [
      'default',
      ['json', { outputFile: path.join(gateDir, 'vitest.json') }],
      new RunningTestFiles(path.join(gateDir, 'vitest-running.txt')),
      new TimingsReporter(),
      ...shardBlob(gateDir),
    ],
  } : {}),
} });
