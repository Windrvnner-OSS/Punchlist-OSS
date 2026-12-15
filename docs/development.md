# Development

## Setup

You need Node.js 22, npm and LibreOffice.

- The program finds LibreOffice with the search in `src/backend/soffice.ts`.
- On Linux the test suite expects LibreOffice at `/usr/bin/soffice` and `setpriv` (util-linux 2.33 or later).
- The full gate also needs LibreOffice Impress and Calibri or Carlito.
- A plain test run skips the tests that need LibreOffice if it is missing.
- The full gate first proves it can convert a workbook, then requires the LibreOffice tests to run.

```sh
npm ci
npm run cli:build
npm link
punchlist --help
```

`npm link` exposes `punchlist` through the `bin` entry in `package.json`. The build gives `punchlist.mjs` a Node
shebang. Without the link, `node dist-cli/punchlist.mjs --help` runs the same file.

The build writes `punchlist.mjs`, `host.mjs` and the local meaning worker into `dist-cli/`. It uses Vite
programmatically and loads no environment file.

`npm run cli:build` also bundles the two meaning search models (about 145 MB) into `dist-cli/meaning-models/`.
The first build downloads them from the pinned release and keeps them in `vendor/meaning-models/`.
Later builds reuse them after checking their checksums.
A build that cannot fetch or verify them fails.
`buildCli` bundles them only when given the `models` option, which the command passes.

The program starts its own host for the current install when it needs one. The shipped build uses the configured
model service. Test builds use stand-ins and temporary profiles.

Control settings come from `src/control.ts`. Rebuild after you edit them.

A newly started host uses the replacement build. To replace a running host, run `punchlist stop host --restart`. It
drains the host and starts this build.

- It can stop an older host that supports the lifecycle request, even if the catalog wire version differs.
- If another launcher already started a compatible replacement, it uses that one.

[Requirements](requirements.md) covers the model services. To rank search by keyword only, set
`search.meaningSearch` to `false`. When search by meaning is on and the models are missing, the meaning-index status
reports it.

## Test and check

| Command | What it does |
| --- | --- |
| `npx tsc -p . --noEmit` | Type-check without emitting files. |
| `npx biome lint --diagnostic-level=error .` | Check blocking lint rules. |
| `npm run check:static` | Run types, lint, tracked-file checks, readability hints, and test policy checks. |
| `npx vitest run [file]` | Run the Node test suite or one test file. |
| `npm run e2e` | Run assembled backend tests with stand-in model services. |
| `npm run check:all` | Verify LibreOffice, run the full local gate, then build the program with the models. |
| `npm run models:verify` | Verify the downloaded meaning model files against their pinned checksums. |
| `npm run e2e:live` | Opt-in live end-to-end tests. Set a model key as described in `.env.example`. |
| `npm run ai:check -- <backend>` | Opt-in live smoke check for a supported model backend. |

The live tests are paid. Never enable them in the shell you use for ordinary checks. The ignored `.env` file is only
for explicit live runs. Never track it or print it.

To run the proofs directly, build the Node test host and socket fixture first.

```sh
node scripts/socket-test-build.mjs
node scripts/host-build.mjs
npx vitest run tests/cli tests/host tests/e2e
```

### What the tests cover

`tests/cli/builtProgram.test.ts` builds the program with a stand-in and runs it as separate processes. It covers
fresh-profile setup, reads, typed deal selection, and an approval receipt issued by one process and answered by
another.

The host suites cover:

- install ownership
- reconnects
- operation recovery
- signed-out behavior
- staged file bytes
- a connection that closes before or after a write is admitted

The Windows jobs also test real named-pipe authorization and a second Windows user. No test needs a production
account.

For the built program's provider routes and retries, run
`npx vitest run tests/cli/northProvider.test.ts tests/cli/openaiProvider.test.ts`. These tests use the shipping
build with provider settings in temporary copies, fake credentials, existing stand-ins and loopback HTTPS. They use
OpenSSL to make temporary test certificates.

For the end-to-end proof, run `npx vitest run tests/host/cliProof`. It builds the program with the scripted
stand-in in `tests/cli/proof/standIn.ts` and runs commands in separate processes against temporary installs. It
covers a 2,376-question Q&A log, document and checklist work, drafting, exports, and two PCs with 120 conflicts.
The stop proofs (`tests/host/cliProofStop*.test.ts`) kill a caller mid-model-call and run `stop host` with callers
still connected, and check that model calls end, finished work stays and the next command runs.
The proof guard requires a scenario, or a stated reason, for every public typed name. The workbook cases need
LibreOffice.

### Sign-in behavior

`login` checks sign-in status first.

- It reads a key from hidden input or stdin only if the host enables key sign-in.
- If only single sign-on is enabled, `login` starts it.
- `login --sso` starts single sign-on explicitly.
- `login --status` reports status without starting anything.
- For a ChatGPT, North or Vertex AI account, `login --callback` reads the completed browser address through hidden input
  or stdin, if loopback did not reach the host.

`login --sso` starts one pending sign-in, held in the host's memory for 10 minutes. `login --callback` finishes it
only on that same running host. These cases refuse the earlier link and address, and `login --sso` must run again:

- the host stops or restarts
- a newer `login --sso` replaces the attempt

A link works once.

A completed ChatGPT account sign-in is saved on this PC and renewed at start. North's and Vertex AI's last as long as
the host. `login --logout` signs out and removes it.

`login --status` shows the host's `waiting` flag when a request is paused on credential replacement.
`tests/host/signInShared.test.ts` covers replacement from a second connection, disconnect and host shutdown.
`tests/host/northAccount.test.ts` uses a stand-in for the token endpoint. For client registration, see
[North setup](requirements.md#north-cohere).

### Checks on GitHub

The workflow runs:

- static checks
- twelve test shards, split by each file's recorded time in `.vitest-timings.json` (`vitest-shard-balancer`)
- a `scale` job that runs `tests/backend/check-agent-scale.test.ts` alone on its own runner. Its 180 s wall-clock
  budget is not relaxed, and the shards leave the file out.
- a Linux job that runs the host confirmation tests together, so `scripts/check-host-confirmation-tests.mjs` reads
  them from one report. The shards also run those files, and every other test file.
- sixteen Windows parts for named pipes, native paths and real disk:
  - nine proof parts; the Office-heavy ones (interrupted and host-death Draft All, two-PC, Q&A log and kept-edit
    proofs) each run on their own runner
  - a host runtime part with the alternate-user named-pipe test, and a part for the remaining host and command tests
  - a journal and shared-folder recovery part, and separate parts for the journal and shared-folder disk benchmarks
  - `guard`, which builds the shipped CLI and runs the host confirmation files together

The Windows matrix names the test files explicitly except for the remaining host tests, which run by folder with
the other host files excluded. Each part writes and checks its own Vitest report.

A job that runs only part of a folder leaves files out with `PUNCHLIST_EXCLUDE_TESTS`. It takes globs separated by
commas or line breaks. The command-line `--exclude` does not reach the projects of a gate run. A skip check with
`--scope platform` looks for stale Windows allowances only in the files that run covered.

`check` (which needs `scale`), `cli-windows` and `pr-body-attribution` gate merges. A local `check:all` is optional.

Re-run a failing Vitest file on its own before you treat a timing failure under load as real.

The tracked-file checks scan text for secrets and attribution, including text added and then removed on the branch.
A separate pull request check applies the shared AI-tool and person attribution rules to the title and
description. It reports the location and kind without quoting the text. It fails when the GitHub API read fails.

### Other test notes

Use `expectOk` to assert Result success. The `require-expect-ok` lint rule bans raw success assertions on `.ok`.

The service-name test checks TypeScript strings and template text under `src/app`, `src/cli` and `src/host` for the
default service name, which screens take from `names.service`. Provider and model names are allowed: the CLI prints them.

- It does not scan connector or control source.
- It does not sanitize runtime text.

A separate assertion checks that model labels use generic tiers and keep the model IDs used for routing.

Vitest uses its configured test and hook deadlines, including CLI overrides. The root custom runner checks
the effective deadlines of collected tests and all six suite hook types before any body can run.
It rejects the offending file and reports its mismatches together. Filtered or skipped registrations are checked
if Vitest collected them. A file that was not collected is not checked.

- Tests that write deal-scale files to disk or start processes use the shared `processTimeout` in
  `tests/deadlines.ts`. Set it at file scope using
  `vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'))` for the budgets that need it.
  List the root-relative test file in `tests/setup/processDeadlineFiles.json`. The runner accepts a changed file-scope
  value only for those files and only when the shared helper supplies it. The runner verifies the effective value and
  the helper’s registration, even when a call is aliased. In a mixed file with explicit process budgets, put it at the
  end and export `keepDefaultDeadlines = true`. That keeps default-budget tests and hooks unchanged, including nested
  ones.
- `tests/setup/deadlineAllowances.json` caps existing held and opt-in budgets by root-relative file,
  registration kind, value and count. Use `"processTimeout"` if the registration uses the shared constant.
  An expanded parameterized test counts once per row.
  Remove held entries as #2084, #2086, #2092, #2095 and #2098 are addressed.
- Vitest stores teardown deadlines in closures and does not expose them on collected hooks. The Vitest import
  facade records the effective `afterAll` and `afterEach` deadline at registration, including when the import
  is aliased. Register teardown hooks through these named imports so the runner can see their deadline.
  The shard probe checks teardown, before and around hooks and verifies that rejected bodies do not run.
- Give every test child one lifetime owner. Use `runChild` or `startChild` in `tests/processChild.ts` for test
  launches. The `tests/processChild*` helpers own waiting, stopping and draining under one inherited deadline.
  At runtime, a managed real launch is admitted only from an active test or hook approved for the shared
  `processTimeout`, with work time left. A measured exception in a listed process file must specify
  `processReason` on its exact deadline allowance to be eligible for child admission. Held allowances without
  that field do not grant launch permission. Admission happens before spawning.
- Stop long-lived fixtures through their owner during teardown, before removing their folders. When the code under
  test launches a child, register its original handle with `reapAtTestEnd` at the launch seam. The reaper waits
  until the test finishes to clean up, so assertions still exercise production behavior.
- Use named lifecycle polls. In CLI proofs use `proofWait` for a named condition and `until` for a poll with
  nested reads that share its deadline. Use `processWait` for shorter lifecycle waits and leave time for named
  failures to report before the outer deadline, including in default-budget tests.
- Vitest and the plain Node CI specs preload the runtime child ownership guard. It reports unowned launches by
  executable and operation. Use the test owner for asynchronous children and `runSync` for bounded synchronous
  calls. Runtime denial and admission are covered in `tests/backend/childOwnershipRuntime.test.ts`.
- Review inner waits, timer races, synchronous calls, CI job limits and configured defaults by hand. Owner timers
  cannot interrupt a blocked event loop. Real Windows tree stop and PowerShell process identity are verified only
  in the host part of CI's `cli-windows` check.
- The shared-folder scale saves use `flushedWritesTimeout` to size the deadline by write count and the measured
  Windows cost per save for each mode, with `processTimeout` as the floor.
- Where a hook can itself wait up to `processTimeout`, `waitedTestTimeout` leaves time for it to report the
  specific failure. Explicit exceptions are counted by the collection runner like other deadline allowances.
- The 2,100-name pair test in `tests/domain/nameRule.test.ts` sets its own deadline. It makes about 2.2 million
  comparisons and takes 2.6 seconds on an idle CPU.

Host-lifecycle tests (`tests/host/`) wait on the event that ends the step, such as a deferred promise resolved by
the code under test, an owned child's result, or a recorded handoff. They poll only where no event exists, such as
for sign-in status held by another process or a clock the loop itself advances. Each such poll says why in a comment.

Run one `check:all` at a time on a shared runner. If CPU contention pushes a test past its deadline, retry that
file with one worker on an idle runner.

`check:all` records stage times and Vitest results under `out/gate/`. Compare two runs with
`node scripts/gate-compare.mjs <before> <after>`.

`scripts/check-skipped-tests.mjs` reports unlisted skips and files Vitest never discovers. Each allowance entry must
name an open issue or an already verified decision.

A shard run reads `.vitest-timings.json`. A file with no time gets the median. On the main branch the merge job reads every
shard's blob report and blends each file's new time into the file, which the next run restores from the Actions cache.
The committed copy is only the first-run seed.

Vitest writes `vitest-running.txt` under `PUNCHLIST_GATE_DIR` as test files start and finish. A canceled CI unit
shard prints the last snapshot from its own gate folder, before the process and memory diagnostics.

### Search relevance

The search relevance suite ranks labelled questions against 1,000 documents and 12,000 pages, in two rooms: one
with 2,000 questions and an English room with 2,100. It reports where the correct document ranks for each question
class. Run it in isolation if other tests slow it down.

The manual Windows `meaning-models` job:

- builds the program
- verifies the bundled models
- runs the CLI smoke test
- benchmarks offline meaning search on all 2,100 seed-1 questions

Both bundles must reach 99% exact hit@8. Partial and paraphrase hit@8 must be within two percentage points of these
values:

| Bundle | Partial | Paraphrase |
| --- | --- | --- |
| medium | 89.4% | 70.9% |
| small | 82.3% | 60.9% |

To run the benchmark locally, run `npm run cli:build` once to download both models.

```sh
npm run models:verify
PUNCHLIST_MEANING_RELEVANCE=1 npx vitest run tests/backend/searchRelevance/meaningReal.test.ts
```

## Code layout

```text
src/cli/       arguments, names, file intake, prompts and result printing
src/host/      local transport, install ownership, sign-in and folder runtime
src/app/       catalog, Store, commands, selectors and workflows
src/domain/    record schemas and pure rules
src/ports/     service and storage interfaces
src/backend/   Node storage, documents, conversions, search and model connectors
src/adapters/  clocks, IDs and the CSV codec
tests/         Node unit, backend, host and end-to-end proofs
```

To expose a command:

1. Register it with the catalog.
2. Add its policy and a typed name.
3. Exercise it with the canonical input and its CLI arguments.
4. Run `tests/app/typedNames.test.ts`, `tests/app/coverage.test.ts` and the relevant CLI tests.

Test business behavior with the same Store and backend the host uses. Use controlled model responses or fake clocks
where you need them. Keep realistic data and concurrency for deal-scale workflows.

## Issues and pull requests

- Work on a separate branch.
- The issue templates require an issue type and a matching label, severity, area and status.
- For a batch, list the fixes as sub-issues in plain bullets.
- Put `Fixes #N` in the pull request for each item it completes.
- Keep commits small, with the issue number in the message.

Before merging, run the independent [adversarial review](review-prompt.md). Wait for the required checks on the
latest commit. Then squash-merge and delete the branch.

No code, docs, commits, issues or reviews attribute a request or decision to anyone, or carry AI attribution. Keep
contributions suitable for a public project.
