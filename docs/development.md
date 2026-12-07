# Development

## Setup

Use Node.js 22, npm, and LibreOffice. The program finds LibreOffice by the search in `src/backend/soffice.ts`; on Linux
the test suite expects it at `/usr/bin/soffice`. The full gate
also needs LibreOffice Impress and Calibri or Carlito. A plain test run can skip tests for an absent LibreOffice.
The full gate first proves a workbook can be converted and then requires LibreOffice tests to run.

```sh
npm ci
npm run cli:build
npm link
punchlist --help
```

`npm link` exposes `punchlist` through the `bin` entry in `package.json`. The build gives `punchlist.mjs` a Node
shebang. Without the link, `node dist-cli/punchlist.mjs --help` runs the same file.

The build writes `punchlist.mjs`, `host.mjs`, and the local meaning worker into `dist-cli/`. The program starts its
own host for the current install when needed. The shipped build uses the configured model service. Test builds
use stand-ins and temporary profiles. The build uses Vite programmatically with no environment-file loading.

Control settings come from `src/control.ts`. Rebuild after editing them. A newly started host uses the replacement
build. Run `punchlist stop host --restart` to drain a running host and start this build. The command can stop an
older host that supports the lifecycle request even if its catalog wire version differs. If another launcher
already started a compatible replacement, the command uses it.
See [Requirements](requirements.md) for
model-service details.

`npm run cli:build` also bundles the two [meaning search models](../vendor/meaning-models/README.md) (about 145 MB)
into `dist-cli/meaning-models/`. The first build downloads them from the pinned release and keeps them in
`vendor/meaning-models/`; later builds reuse them after checking their checksums. A build that cannot fetch or verify
them fails. `buildCli` bundles them only when given the `models` option, which the command passes. To rank by keywords only, set `search.meaningSearch` to `false`. When search by meaning is on and the models
are missing, the meaning-index status reports it.

## Test and check

| Command | What it does |
| --- | --- |
| `npx tsc -p . --noEmit` | Type-check without emitting files. |
| `npx biome lint --diagnostic-level=error .` | Check blocking lint rules. |
| `npm run check:static` | Run types, lint, tracked-file checks, readability hints, and test allowance checks. |
| `npx vitest run [file]` | Run the Node test suite or one test file. |
| `npm run e2e` | Run assembled backend tests with stand-in model services. |
| `npm run check:all` | Verify LibreOffice, run the full local gate, then build the program with the models. |
| `npm run models:verify` | Verify the downloaded meaning model files against their pinned checksums. |
| `npm run e2e:live` | Opt-in live end-to-end tests. Set a model key as described in `.env.example`. |
| `npm run ai:check -- <backend>` | Opt-in live smoke check for a supported model backend. |

The live tests are paid. Never enable them in the shell used for ordinary checks. The ignored `.env` file is for
explicit live runs only and must not be tracked or printed.

Build the Node test host and socket fixture before running the proofs directly.

```sh
node scripts/socket-test-build.mjs
node scripts/host-build.mjs
npx vitest run tests/cli tests/host tests/e2e
```

`tests/cli/builtProgram.test.ts` builds the program with a stand-in and runs it as separate processes. It covers
fresh-profile setup, reads, typed deal selection, and an approval receipt issued by one process and answered by
another. The host suites verify install ownership, reconnects, operation recovery, signed-out behavior, staged file
bytes, and what happens when a connection closes before or after a write is admitted. The Windows jobs also test
actual named-pipe authorization and a second Windows user. No test requires a production account.

Run `npx vitest run tests/cli/northProvider.test.ts tests/cli/openaiProvider.test.ts` for the built program's
provider routes and retries. The tests use the shipping build with provider settings in temporary copies, fake
credentials, existing stand-ins, and loopback HTTPS. They use OpenSSL to make temporary test certificates.

Run `npx vitest run tests/host/cliProof` for the end-to-end proof. It builds the program with the scripted stand-in
in `tests/cli/proof/standIn.ts` and runs commands in separate processes against temporary installs. It covers a
2,376-question Q&A log, document and checklist work, drafting, exports and two PCs with 120 conflicts. The proof
guard requires a scenario or a stated reason for every public typed name. The workbook cases require LibreOffice.

`login` checks sign-in status first. It reads a key from hidden input or stdin only if the host enables key sign-in.
If only single sign-on is enabled, `login` starts it. `login --sso` starts single sign-on explicitly and
`login --status` reports status without starting it. For a ChatGPT or North account, `login --callback` reads the
completed browser address through hidden input or stdin if loopback did not reach the host. `login --sso` starts one
pending sign-in held in the host's memory for 10 minutes. `login --callback` finishes it only on that same running host:
if the host stops or restarts, or a newer `login --sso` replaces the attempt, the earlier link and address are refused
and `login --sso` must run again. A link works once. A ChatGPT account sign-in, once complete, is saved on this PC and
renewed at start; North's lives for the life of the host. `login --logout` signs out and removes it.
`login --status` exposes the host’s `waiting` flag when a request is paused on credential replacement.
`tests/host/signInShared.test.ts` exercises replacement from a second connection, disconnect, and host shutdown.
See [North setup](requirements.md#north-cohere) for client registration.
`tests/host/northAccount.test.ts` uses a stand-in for the token endpoint.

The workflow checks on GitHub cover static checks, ten test shards weighted by `tests/unit-times.json`, a `scale` job
that runs `tests/backend/check-agent-scale.test.ts` alone on its own runner (its 180 s wall-clock budget is not
relaxed; the shards leave the file out), and a Linux
job that runs the host confirmation tests together so `scripts/check-host-confirmation-tests.mjs` reads them from one
report (the shards also run those files, and every other test file). Windows runs four jobs for the named pipes and native path handling:
the end-to-end proofs in two timed shards (`tests/host/cliProof*` and `tests/host/cliStandIn*`), the rest of
`tests/host` with `tests/app/actionConfirmation.test.ts` and `tests/cli/dealLedger.test.ts`, and the confirmation
files. A job that runs part of a folder leaves files out with `PUNCHLIST_EXCLUDE_TESTS` (globs separated by commas or
line breaks); the command-line `--exclude` does not reach the projects of a gate run. A skip check with
`--scope platform` looks for stale Windows allowances only in the files that run covered.
`check` (which needs `scale`), `cli-windows` and `pr-body-attribution` gate merges. A local `check:all` is optional.
Re-run a failing Vitest file on its own before treating a timing failure under load as real.

The tracked-file checks scan text for secrets and attribution, including text introduced and then removed on the
branch. The pull request check separately uses the shared AI-tool and person attribution rules on the title and
description. It reports the location and kind without quoting the text, and fails when the GitHub API read fails.

The vendor-name test checks TypeScript strings and template text under `src/app`, `src/cli`, and `src/host`.
It excludes fixed host protocol and registry inputs, and does not scan connector or control source. It does not
sanitize runtime text. A separate assertion verifies that model labels use generic tiers while preserving model IDs
for routing.

Vitest keeps its default test and hook deadlines. The real-folder test in `tests/backend/logRepository.test.ts`
sets its own deadline because it flushes writes to disk. The issues-import undo proof waits up to 150 seconds for the
import's follow-up work, which took over 60 seconds on a loaded runner, and the provider sign-in polls wait up to 30
seconds for a request to reach the service. Run one `check:all` at a time on a shared runner. If CPU
contention pushes a test past its deadline, retry that file with one worker on an idle runner.

`check:all` records stage times and Vitest results under `out/gate/`. Compare two runs with
`node scripts/gate-compare.mjs <before> <after>`. `scripts/check-skipped-tests.mjs` reports unlisted skips and files
Vitest never discovers. Its allowance entries must name an open issue or an already verified decision. A timed
shard uses `tests/unit-times.json` and gives new files the recorded median until they are measured.

Vitest writes `vitest-running.txt` under `PUNCHLIST_GATE_DIR` as test files start and finish. A canceled CI unit
shard prints the last snapshot from its own gate folder before the process and memory diagnostics.

The search relevance suite ranks 2,000 labelled questions against 1,000 documents and 12,000 pages. It reports
where the correct document ranks for each question class. Run it in isolation if other tests are putting it under
load. The manual Windows `meaning-models` job builds the program, verifies the bundled models, runs the CLI smoke
test, and benchmarks offline meaning search on all 2,100 seed-1 questions. Both bundles must reach 99% exact hit@8. Partial and
paraphrase hit@8 must be within two percentage points of 89.4% and 70.9% for medium and 82.3% and 60.9% for small,
respectively. Run `npm run cli:build` once to download both models before running the benchmark locally.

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

To expose a command, register it with the catalog, add its policy and a typed name, and exercise it with the
canonical input and its CLI arguments. Run `tests/app/typedNames.test.ts`, `tests/app/coverage.test.ts`, and the
relevant CLI tests. Test business behavior with the same Store and backend used by the host. Use controlled model
responses or fake clocks where necessary, and keep realistic data and concurrency for deal-scale workflows.

## Issues and pull requests

Work on a separate branch. The issue templates require an issue type and matching label, severity, area, and status.
For a batch, list the fixes as sub-issues in plain bullets. Use `Fixes #N` in the pull request for each item it
completes. Keep commits small, with the issue number in the message.

Before merging, run the independent [adversarial review](review-prompt.md) and wait for the required checks on the
latest commit. Squash-merge and delete the branch. No code, docs, commits, issues or reviews attribute a request or
decision to anyone or carry AI attribution. Keep contributions suitable for a public project.
