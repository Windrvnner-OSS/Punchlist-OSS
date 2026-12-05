# Development

This page explains how to build, run, and test Punchlist. The UI runs in two places: in a browser on stand-in (mock) services, called the browser demo, and in the Electron desktop app on the real backend (`src/backend/`).

## Prerequisites

You need the following:

- Node.js 22 (see `.nvmrc`) and npm
- Google Chrome at `/usr/bin/google-chrome` for browser tests. Set `PUNCHLIST_CHROME_PATH` to the absolute
  executable path when Chrome is installed elsewhere.
- LibreOffice at `/usr/bin/soffice`. `npm test` skips the tests that need it when it is missing; `npm run check:all`
  first converts a small workbook with it (`node scripts/office-check.mjs` runs that check alone) and stops if it
  cannot, then runs those tests on it rather than skip them. Two tests also need an extra part. `npm test` skips each
  one without it; `npm run check:all` and CI run them and fail without it:
  - The presentation file-name field test needs LibreOffice Impress.
  - The spreadsheet column-width test needs Calibri or Carlito; without either, it fails on a column width.

## Setup

```sh
npm ci                  # install dependencies and the pre-commit hook (lint-staged and a secrets check)
cp .env.example .env    # for live runs only: put the model key in .env, which git ignores
```

### Meaning search controls

Control edits in `src/control.ts` take effect on the first launch of the installed build that carries them. When the
desktop meaning search route is enabled, an unstaged build reports missing model files with index status. To build
locally without model files, set `search.meaningSearch` to `false` before building. Tests can inject a deterministic
encoder or turn meaning search off in their control override. Browser mock builds use deterministic fixtures and
require no native inference imports. The desktop build emits `dist-desktop/meaning-worker.mjs` separately.
The worker loads q8 CPU models on demand from `vendor/meaning-models/{small,medium}` in development and
`resources/meaning-models/{small,medium}` when installed. It reports model loading to standard error.
Inference reads local files and does not download model assets.
The `punchlist` program ranks by meaning as the app does: `npm run cli:build` emits `dist-cli/meaning-worker.mjs` and
links `vendor/meaning-models` as `dist-cli/meaning-models` when the models are staged, and the host reads them from
beside itself. A test build without staged models skips the meaning proof (`tests/desktop/cliProofMeaning.test.ts`).

## Run

```sh
npm run dev             # run the browser demo with Vite
npm run build           # type-check and build into dist/
npm run serve           # serve dist/ on port 4178 (used by the browser tests and screenshots)
npm run desktop         # build and open the desktop app on the real backend (folders in %LOCALAPPDATA%\Punchlist)
npm run cli:build       # build the `punchlist` program into dist-cli/ (punchlist.mjs and the host it starts)
npm run installer       # verify staged models and build the Windows x64 installer into out/installer
```

Stage [LibreOffice](../vendor/libreoffice/README.md) and the
[pinned meaning model asset](../vendor/meaning-models/README.md) before building a Windows x64 release.
The repository maintainer publishes the pinned `Meaning-Models-1` asset separately. The installer verifies both
bundles and keeps the worker and x64 CPU runtime outside the ASAR archive.

On Windows, run `node tests/desktop/meaningPackaged.spec.mjs` after the desktop build to package the app and
smoke-test the small model. With neither model staged, it reports a skip. Incomplete staging, a failed model load
or a failed encode exits unsuccessfully. The `desktop-windows` job is non-gating for merges.
To verify both models and index replacement from an installed copy, pass the installed executable path as the
argument, quoted when it contains spaces. For release verification, install in a path with spaces and start the app
offline with each model selected in the build's control file. Keep the same local deal data across the update and
verify the previous generation serves until the replacement completes. Record installer size delta and the
full-room build, cold model and vector load, query encode, warm scan and cross-deal timings on Windows x64. Record
idle, peak and post-idle RSS. The release budget is 1.2 GiB incremental peak RSS above packaged idle.

The full seed-1 offline relevance benchmark is opt-in. With both bundles verified and staged, run the command
below. It evaluates all 2,100 questions, reports hit@8 by question class for both models, and enforces the
release thresholds. Both models must reach 99% exact hit@8. Partial and paraphrase hit@8 must be within two
percentage points of 89.4% and 70.9% for medium and 82.3% and 60.9% for small, respectively.

```sh
PUNCHLIST_MEANING_RELEVANCE=1 npx vitest run tests/backend/searchRelevance/meaningReal.test.ts
```

For an alternate cache, set `PUNCHLIST_MEANING_MODELS_DIR` to a directory with the same `small/` and `medium/`
runtime layout. The benchmark verifies those bytes against the tracked manifest.
Add `--reporter=json --outputFile=out/meaning-relevance.json` to retain both measured tables in test metadata.

## Test and check

| Script | What it does |
| --- | --- |
| `npm test` | Runs the unit tests with Vitest: domain, Store, commands, components, repository contract, and backend |
| `npm run e2e` | Runs the composed backend end to end, on a stand-in model. |
| `npm run e2e:live` | Runs end-to-end tests on Anthropic (add `-- tests/e2e/live-agent.test.ts` to choose a file). Uses Haiku by default and needs an API key in `.env` or `PUNCHLIST_AI_KEY`. |
| `npm run ai:check -- openai` | Runs a live smoke check on an OpenAI-compatible endpoint. Substitute `claude` or `north` to check those providers. Supply the matching key or token and configure the endpoint for OpenAI-compatible or North. |
| `npm run desktop:live` | Opens the desktop app, signed in with that key when no key has been entered (`npm run desktop` ignores the key). |
| `npm run desktop:test` | Builds the desktop app and runs it end to end on temporary folders (on Linux, run `xvfb-run -a npm run desktop:test`). |
| `npm run browser` | Runs every browser suite against `dist/`, five at a time (add `-- --jobs 3 keyboard` to set how many suites run at once and which suites run), and starts its own server. `--shard 2/4` runs only the second of four groups of suites of about equal time, split by each suite's CI time in `tests/browser/suite-times.json`. |
| `npm run browser:times` | Rewrites `tests/browser/suite-times.json` from the suite times of the latest `npm run check:all`. |
| `npm run typecheck` | Type-checks with TypeScript, with no output files. |
| `npm run lint` | Runs Biome (lint only, no formatter). |
| `npm run check` | Runs the static checks and the unit tests. |
| `npm run check:static` | Runs the type and lint checks, then the source checks described below. |
| `npm run check:all` | Runs `check`, the build, browser suites, and desktop smoke and sign-in checks. CI on GitHub runs the same steps as parallel jobs on every pull request and push to `main`, and the desktop checks on Windows as well (that job does not gate merging); the required checks (`check`, `desktop`, `browser (1)` to `browser (4)`, and `pr-body-attribution`) gate merging, so a local run is optional. |
| `npm run screens` | Takes screenshots of every main screen into `out/` (add `-- 1440x900 --pdfs <folder>` for options). Needs `npm run serve`. |
| `npm run package` | Optional local release ZIP containing the app, source, and `docs/`, written to `out/punchlist-<version>.zip`. |

To open a command to the command line, add its policy line, its row in `src/app/typedNames.ts` (drop `planned`), and
move its rows in `tests/app/coverage/` to `step: 'public'`; `npx vitest run tests/app/typedNames.test.ts
tests/app/coverage.test.ts` fails until all three agree.

The app workflow test runs deal-scale imports, question drafting, folder matching, and Q&A log updates through a
Store with stand-in ports. Run the test in Node without a window. The fake-clock tests in
`tests/app/qaLogWatch.test.ts` cover automatic log updates, restarts, busy retries, and simultaneous edits.

```sh
npx vitest run tests/app/coreWorkflows.test.ts --environment node --no-file-parallelism
```

The Q&A log and file-import command scenarios are listed under [Import and Q&A log coverage](#import-and-qa-log-coverage).
The hosted tests exercise command dispatch without a window. The same cases define what the built CLI must verify.

The search relevance report (`tests/backend/searchRelevance.test.ts`) ranks 2,000 labelled questions over a seeded room
of 1,000 documents and 12,000 pages through `AiService.rankDocuments`, and prints, for each class of question, how
often the right document is first, within the first page of results (`limits.docsPerCall`) and found at all. It runs
seed 1 by default and takes about 90 seconds a seed. `PUNCHLIST_RELEVANCE_SEEDS=1,2,3` runs more seeds, and
`PUNCHLIST_RELEVANCE_ARMS=b` also runs a stand-in query-variant writer that knows each answer (no model is called), so
its tables are bounds, a best case and a worst case, not a model's result. It takes several minutes.

The static checks scan tracked files for secrets and attribution.
They also scan the text each branch commit adds, and its commit message, so a secret or attribution added and then
removed in the same branch still fails.
The history scan of secrets runs with `--all` (`npm run check:tracked` and CI), not in the pre-commit hook.
On `main` itself the added text of past commits is not re-scanned for attribution or secrets; the pull-request run is
the gate.
Attribution still scans the latest 200 commit messages there.
Attribution includes a role credited with a decision and an email address outside the allowed examples,
GitHub no-reply addresses, and Dependabot's address only on an exact `Signed-off-by` line in a commit message.
Attribution refuses every AI co-author trailer, the repository's coding agent included; the agent may be a commit's
author.
Two squash commits already on `main` carry that trailer, and the commit message scan skips exactly those two
(`scripts/pushed-commits.mjs`).
The readability script also lists added `src/` lines that name a guess (overlap, fuzzy, fallback, repair and the like).
After readability hints, `scripts/check-pane-of-glass.mjs` checks UI imports, service and repository access,
browser storage, cookies, the Cache API, network calls, timers, list work, loops, length limits, dates, and patterns.
A UI `import()` or `require()` call must name its module with a plain string, `require` is
used only in such a call, and UI code reads `import.meta` only as `import.meta.env`; anything else counts as an import.
Every match is listed line by line in `scripts/pane-of-glass-baseline.json`, a JSON array of allowances.
The blocking `scripts/check-ui-operations.mjs` check follows TypeScript symbols from screens and shell
composition into app workers. It reports the file, location and resolved symbol chain. The first group in
`scripts/ui-operations-baseline.json` lists the remaining Q&A draft Discard paths. The second covers file workflows,
imports, logs and exports outside the migrated recovery path.
The check follows approved display methods and class constructors to detect operations reached through them.
The scanner recognizes the validated synchronous close entry by its declaration. It recognizes install dispatch,
startup and mount at their shell composition sites. In the browser demo it also recognizes the named test
globals, index fixture and peer controls. The scanner still follows operations reached through screen props,
casts, aliases, wrappers, and form or lifecycle callbacks.
Each temporary path has one owner. The earliest migration that moves a shared entry point owns its paths,
including the shell composition, typed notice actions and indexing Resume in 4d-2 (#1739).
A path is matched by its file, symbol chain and occurrence (its position among the file's hits of that chain), so
editing a line that still reaches the same operation needs no new entry; the line's text and column do not matter.
It rejects a chain with more hits than the baseline allows, reporting each line it is reached on, and stale entries,
and the merge base caps each group's paths. A group deleted by its own migration may hand each exact baseline entry
once to a group that followed it in the merge base, with the same file, symbol chain, source text, column and occurrence
in the prior baseline, current baseline and current source.
The focused window catalog suites in `tests/app` cover record requests, deal operations, document reads, startup,
and toast intents. The portfolio and host confirmation suites exercise the owning Store and both hosted transports.
The vendor-name test and the skipped-test gate use the same format
in `scripts/vendor-names-allowance.json` and `scripts/skipped-tests-allowance.json`.
An allowance is `{ file, kind, line, count, issue }` or `{ file, kind, line, count, decision }`.
`line` is the trimmed text of the matching line, and `count` is how many times it matches in that file.
For a skipped test `line` is the test's full name.
The vendor-name test reads the string literals, template parts, and JSX text of `src/ui/**/*.ts(x)` and
`src/app/**/*.ts(x)`. It also checks that the session gives Settings the generic tier labels,
while retaining provider model IDs for routing.
Text written outside `src/ui` and `src/app` can still reach a screen, such as control-file startup errors and
backend error messages. The source scan covers only the two directories above.
Issue #1241 tracks the vendor name shown in a startup error from `src/control.ts`.
It does not read comments, html, css, or json files, names held only in identifiers, names split by concatenation,
or names with a digit attached (`gpt4o`, `claude3`).
Exactly one of `issue` (an open issue number) or `decision` (a line of `docs/decisions.md` that is on
`scripts/verified-decisions.json`) is set.
A decision never covers a `timer` entry: a timer decides when something happens (#1407). Screens use `store.after`,
`store.repeat` and `store.now` instead.
Skipped-test entries also carry `platform` and `reason`.
`node scripts/check-pane-of-glass.mjs --list` prints the matches not yet listed, and `--lower` lowers each count to
its matches and removes entries that no longer match; neither adds an issue or decision.
`node scripts/check-allowance-history.mjs` compares each allowance file with `main`.
Every entry, whether it cites an issue or a decision, can only be kept, lowered, or removed.
So a new flagged line in `src/ui` cannot be added: it belongs in `src/app`, formatting helpers included, unless it
is an edit of a listed line that the move rule below accepts.
Editing a listed line (renaming a variable, reformatting) changes its text, and so its key.
An `issue` entry may move to the new text when the diff with `main` shows a one-for-one swap: the same file, kind,
and issue; the old line and the new line at the same position of one hunk that removes as many lines as it adds;
and the old line's matches on the branch fallen by the moved count, so one of two identical lines can move.
The moved entries together take at most what the old entry lost.
The check cannot tell an edit from a replacement: a swap may put a different match of the same kind, under the same
issue, in the old line's place, so review still reads every moved line.
To move one, run `node scripts/check-pane-of-glass.mjs --list`, which prints the new text, and change the entry's
`line` to it, keeping its issue.
A `decision` entry never moves: to edit a line listed under a decision, first move the formatting into a helper the
check does not flag, or relabel the entry under an open issue in an earlier pull request.
Renaming a screen file is not a move; its entries count as new.
An entry whose issue `main` already names keeps that issue, with exact exceptions for the display decision in
#1384. They cover numeric cell alignment (#1245), three active-step verb matches on one line (#1376), and the filter
menu's pinned last option (#1398). Each switch requires the original file, kind, line, count, and issue.
A decision entry can switch to an issue.
A `decision` entry needs a decision already on `main`'s `scripts/verified-decisions.json`, so a decision verified in a
pull request cannot be used in that same pull request.
An allowance file that `main` does not have yet has no ceiling, except the pane-of-glass baseline: when `main` has no
array baseline, the ceiling is the matches `main`'s own `src/ui` has.
`node scripts/check-open-issues.mjs` runs in CI only and fails when an issue named in an allowance is not open.
If the checkout lacks the history needed for comparison, the diagnostic gives the Git command to fetch it.
`node scripts/check-skipped-tests.mjs <vitest.json>` fails on a skipped test that is not listed.
Each CI job passes its own scope, so an entry that no longer matches is reported only by the job that could see it.
A skipped-test entry with `root: true` is for a skip that happens only when the tests run as root: it excuses a
skip, and is reported when it no longer matches, only in a run as root (CI never runs as root).
`node scripts/check-skipped-tests.mjs --files` fails on a test file that Vitest never runs.
It compares the tracked `.test` and `.spec.ts(x)` files under `tests/` with what `vitest list` gives, so an
`exclude` in `vitest.config.ts` counts; only the live tests and the AI check, which a plain run leaves out, are not
reported.
The timer, list, loop, limit, date, and pattern kinds catch only these forms:
any reference to `setTimeout`, `setInterval`, or `requestIdleCallback`;
a call of a list method named in `scripts/pane-of-glass-rules.mjs` (such as `.sort`, `.filter`, `.slice`, `.forEach`,
`.reverse`, or `.indexOf`) or of `Object.groupBy` or `Map.groupBy`;
a `for`, `while`, or `do` loop;
a comparison with anything but 0 of a plain dotted `.length` or `.size` read, or of `+` or `-` arithmetic containing
one (computed reads such as `rows['length']` and other arithmetic such as `rows.length * 2` are not caught), an
assignment to `.length`, and a numeric `maxLength`, `minLength`, `min`, or `max` attribute;
`Date.parse`, `Date.UTC`, `Date.now`, and `new Date` with arguments;
and a regex literal or a `RegExp` call.
Any other method, property, or construct is review's job, for example `.map`, `.flatMap`, `.includes`, `.join`,
`.concat`, `.at`, `.replace` without a regex, `.split`, `.trim`, `.startsWith`, `.pop`, `.shift`, `Array.from`,
`new Set`, a bare `.length` read, `Math.min`, `Math.max`, a method name held in a variable,
`Function.prototype.call`, destructured `length` or `Date.parse`, `performance.now`, `queueMicrotask`, plain `if`
logic on state, references that are not called (`const f = Date.now`, `rows.sort` passed as a value), and named
constants.

- `ci.yml` runs the repository checks. The `desktop-windows` job is non-gating for merges. It runs the packaged
  model smoke when the payload is staged. The manually dispatched installer job depends on this job and stages
  the pinned model asset before building, running the both-model check, and uploading the installer.
- `pr-body-attribution.yml` uses the shared attribution patterns on a pull request's title and description. It only
  reads: the check fails and names each line to delete, and fails when the GitHub API read fails.

A new browser suite needs an entry in `tests/browser/suite-times.json` (a unit test checks the file lists every suite).
After `npm run check:all`, `npm run browser:times` rewrites the file from that run's suite times, scaled to CI speed,
and lists what changed: commit it with any pull request that adds a suite or makes one noticeably slower.
`npm run browser:times -- out/gate/<time>` takes the times of an earlier run instead.

Vitest divides its discovered files using the measured durations in `tests/unit-times.json`. To refresh the file,
take `endTime - startTime` in milliseconds from each file in a complete `vitest.json`. Record the median across
all files and keep durations of at least five seconds keyed by repository-relative path. Untimed files use the median.

Vitest writes `vitest-running.txt` under `PUNCHLIST_GATE_DIR` as test files start and finish. A canceled CI unit
shard prints the last snapshot from its own gate folder before the process and memory diagnostics.

The Store is the object that holds the app's state and runs its commands; see [architecture.md](architecture.md).

Each `npm run check:all` run writes its stage times and test results to `out/gate/<time>/`: `gate.json` (each stage's
command, seconds and exit status), `vitest.json`, `browser.json` (each suite's checks, time and re-runs) and
`smoke.json` (the desktop smoke check IDs). A change that speeds up the tests shows it keeps coverage with
`node scripts/gate-compare.mjs <before> <after>`, which prints each stage's difference and exits 1 if any Vitest test,
smoke check or stage that passed before is missing, skipped or failing after, or if a browser suite has fewer checks
or passes. It lists the browser PASS lines seen only before, since their notes can change between runs. Both folders
must be under `out/gate/`; the scripts read and write run folders nowhere else. Standalone commands write nothing
there. The full gate starts native smoke alongside the longest browser suite in the same two-slot queue.
Its stage time overlaps the browser stage, so use `gate.json`'s `wallSecs` for the elapsed time of the whole gate.

### Linux test runner troubleshooting

On Linux, the browser suites' layout checks expect Inter in place of Segoe UI: install the `fonts-inter` package and
copy `tests/browser/fonts.conf` to `/etc/fonts/conf.d/56-prefer-inter.conf`, as CI does.
The layout checks are calibrated to Inter 4.1, which CI installs; Inter 4.0 measures a pixel wider and fails the
`families` chip check.

Run one `npm run check:all` at a time on a shared runner. CPU contention can push the checklist Retry test past
Vitest's five-second timeout. On Linux with cgroup v2, `cat /sys/fs/cgroup/cpu.max` shows the CPU quota and period.
For example, `400000 100000` allows four cores' worth of CPU time even if the guest exposes five vCPUs. Retry the
test with one worker when the runner is idle.

```sh
npm test -- --maxWorkers=1 tests/backend/checklistImportAi.test.ts -t 'failing points are set aside'
```

For the file-name and spreadsheet formatting tests, `/usr/bin/soffice` should point to a stable LibreOffice
installation with Writer, Calc, and Impress. The spreadsheet width check also needs Calibri or Carlito.
Verify the executable and font before the run.

```sh
/usr/bin/soffice --version
fc-match -f '%{family}\n' Calibri
npm test -- --maxWorkers=1 tests/backend/documents.test.ts tests/backend/logEdit.test.ts \
  -t 'field that prints|presentation prints|fills a cell and adds a row|keeps the column widths'
```

If a conversion or edit fails with `nothing was reported`, LibreOffice did not write the macro completion
file. A LibreOffice pre-release build can exit successfully without running the macro. LibreOffice 26.2.7.3
with Carlito passes the file-name and formatting checks (#176).

### Deal-folder command coverage

Folder migration coverage follows the audit rows below. The typed names are planned CLI names, not available commands.
The tests in `tests/app/hostedFolderScan.test.ts` exercise hosted dispatch directly.

| Audit row | Typed operation | Catalog entry |
| --- | --- | --- |
| files#6 and files#7 | `add deals`, with or without `--folder` | `CreateDeal` |
| files#8 | `add folders --preview` or `add deals --preview` | `ScanDealFolder` |
| files#11 | `edit deals` | `EditDeal` |
| files#12 | `remove folders` | `RemoveFolder` |
| files#13 (RestoreDealFolder) | `restore folders` | `RestoreFolder` |
| files#14 | `add folders` | `AddFolders` |
| files#15 (missing rows) | `folders --missing` | `MissingFolders` |
| files#15 (find local copies) | `locate folders` | `LocateDealFolder` |
| files#15 (use selected copies) | Apply the selected placements | `UseLocatedFolders` |

Rows files#3 and files#9 were window-only form controls and are removed. The stored folders and indexing counts
from files#10 remain available through `GetDeal` and `IndexingProgress`.

### Import and Q&A log coverage

Imports and the Q&A log use the public catalog with the mock backend. The command tests cover these paths. The typed
names are in `src/app/typedNames.ts`.

| Workflow | Public command |
| --- | --- |
| Read a file or paste, map worksheet columns, and review omissions, repeats, and wording | `import items --preview` |
| Apply selected removals and rewordings from a held preview | `import items --preview-handle <handle>` |
| Page the outcomes of a Q&A import, with waiting rows, without writing | `import questions --preview -f <file>` |
| Confirm the preview identity, import the rows, and return an Undo handle | `import questions -f <file>` |
| Page the changes of the last import and the questions changed since | `undo imports --preview` |
| Confirm and revert the named import; refuse a handle a later import superseded | `undo imports` |
| Revert the list and unchanged deal operations | `undo imports --checklist <handle>` |
| Page the points and destinations of an issues list without attaching the source | `import issues --preview` |
| Import the unblocked points and return Undo; a repeat makes no new changes | `import issues -f <file>` |
| Confirm removal of a list by its number and return Undo | `remove issues <list>` |
| Clear Changed for the named questions on this PC only | `mark questions <numbers> seen` |
| Show the linked file, last update, wait state, pending placements, and Undo for displaced app values | `log` |
| Restore displaced app values and remove their Deleted entries using the handle from `log` | `undo <handle>` |
| Start a fresh attempt while the busy log is waiting | `log --retry` |
| Create the first log in a typed folder, or record a move, and return Undo | `log --folder <path>` |
| Link an existing spreadsheet; refuse a file linked to another deal | `log --adopt <path>` |
| Accept an offered row from `log`; refuse a stale file or hash | `place edits` |

The Undo handle in `log` describes the most recent update and is replaced by the next update.

The tests are `tests/app/qaSeenMark.test.ts`, `tests/app/qaLogWatch.test.ts`, `tests/app/qaLogCommands.test.ts`,
`tests/app/qaImportCatalog.test.ts`, and `tests/app/issuesListCatalog.test.ts`. The built CLI runner must also verify
typed routing, confirmation, and receipts for each row.

The browser tests cover the firm checklist shelf in Settings and the deal screens that use its lists.

### Test hooks

Browser suites that need a deal seed it with the shared `createDeal` fixture, which scans the supplied paths with
the stand-in document service and runs the Store command.

The browser build runs on stand-in services (`src/adapters/mocks.ts`), with these test hooks on `window`:

| Hook | What it does |
| --- | --- |
| `store` | The app's Store |
| `__peer` | Acts as another PC |
| `__down` | Makes the services unreachable (offline) |
| `__fail` | Fails a chosen type of service call |
| `__sheets` | Stands in for LibreOffice reading a spreadsheet |
| `__oneDrive = false` | Acts as if OneDrive is not running |
| `__copies` and `__places` | Set a document's copies |
| `__sameRoom` and `__alsoIn` | Make another deal hold the same data room |
| `__addressed` | Lists the question texts the stand-in model proposes under a chat answer |

To test two copies of the code side by side, give the second copy its own port: `PUNCHLIST_PORT=4201 npm run browser -- …`.

### Screenshots

The README's screenshots in [images](images) come from `node scripts/readme-shots.mjs`, which needs `npm run serve`. The script uses the browser demo with a deal of 2,000 questions, in dark and light, at 1440×900.

The README shows every screen in light mode. Its **Dark mode** section shows the Q&A page as one looping wipe from light to dark and back (`dark-mode.webp`). Because GitHub runs no scripts in a README, the animation is made from the light and dark pair with ffmpeg:

```sh
ffmpeg -y -loop 1 -t 3 -i docs/images/qa-light.jpg -loop 1 -t 4.4 -i docs/images/qa-dark.jpg \
  -loop 1 -t 3 -i docs/images/qa-light.jpg -filter_complex "[0]scale=1200:750,fps=25[a];[1]scale=1200:750,fps=25[b];\
[2]scale=1200:750,fps=25[c];[a][b]xfade=transition=wipeleft:duration=1.4:offset=1.6[ab];\
[ab][c]xfade=transition=wiperight:duration=1.4:offset=4.6" -c:v libwebp_anim -q:v 90 -loop 0 docs/images/dark-mode.webp
```

The design reference screens in [design](design) show the same sample deal at 1280×736, one file per theme.

## Code layout

```
src/domain/    records, transitions, and invariants (pure code, with no side effects)
src/app/       the Store, commands, and orchestration
src/ports/     the interfaces between the app and the outside world
src/adapters/  browser implementations and mock services
src/backend/   the real backend on Node.js, put together in compose.ts
src/ui/        Preact components
src/shell/     wiring for the browser demo and the desktop window, and the bridge between the window and the backend
src/desktop/   the Electron main process and preload script
src/cli/       the `punchlist` program: words and flags in, one catalog request to the host out, result printed
tests/         unit, backend, end-to-end, and browser tests
scripts/       test runners, screenshots, packaging, and the secrets and attribution checks
public/vendor/ License for the PDF.js preview and worker bundled from pdfjs-dist
```

## Documentation

The rest of the project is documented in these places:

- [architecture.md](architecture.md) explains how the parts fit together.
- [decisions.md](decisions.md) lists the decisions in force.
- [requirements.md](requirements.md) covers Windows setup, including the model provider, organization name, OneDrive folder, and checks after installation.
- [linking-design.md](linking-design.md) describes the parts, not yet built, of the design that links checklist items to findings and Q&A questions (#2).
- [facts-design.md](facts-design.md) describes the deal facts record, not yet built, and the rules it follows (#67).
- [deal-screen-design.md](deal-screen-design.md) holds the mock-up and screens, not yet built, of the rebuilt deal screen.
- [design.md](design.md) describes how the app looks, with reference screenshots.
- [review-prompt.md](review-prompt.md) is the adversarial review prompt for every pull request.
- The detailed contracts are the TSDoc comments in `src/ports/index.ts` and `src/backend/*.ts`, and the tests.

## Issues and pull requests

- Every bug and every Build list item (a planned feature or change) is a GitHub issue, made from the templates in the repository's **Issues** tab. A bug has the label `bug` and the issue type Bug; a Build list item has the label `build list` and the issue type Feature. There is no project board.
- Labels carry everything else: severity (`severity: major`, `minor`, or `polish`), area (`area: …`), and status. Bugs use the statuses `needs triage` and `discuss`; Build list items use `status: to decide`, `to design`, `decided`, `building`, `on hold`, and `later`.
- A fixed bug or a built item is closed as completed. Issues that are "Not an issue", "No longer applies", or "Dropped" are closed as not planned, with that label.
- Commits say `(#N)`. A pull request that fixes a bug or finishes an item says `Fixes #N`, so that merging it closes the issue. Review findings go on the pull request as review comments.
- Before a release, check its assets for unreviewed files and identifying metadata such as author fields, local paths, and build machine names.
- Before pushing commits, check that each commit's author and committer are the intended identities, using their GitHub noreply addresses.

### Batches

A batch is a Build list issue with the `batch` label that lists several fixes, each worked as its own pull request.
A batch is opened from the **Batch** template. Each fix is a sub-issue of the batch and is listed under Fixes as
a plain bullet (`- #N summary`), never as a task-list checkbox.
The batch's **How the batch is worked** section sets that batch's own rules.
These rules hold for every batch, in addition:

- Set the definition of done in the batch issue before the first pull request, with separate acceptance criteria for
  each goal, so the final status of every goal is clear.
- Open a pull request only once its design is proved to hold where the guarantee is enforced: for example, ownership
  is checked before a file is published, evidence before a finding is saved, and separate inputs stay separate before
  a draft is made. When a review exposes a wrong assumption, re-examine the design rather than patching the reported
  case. Open it as a draft at that point, so the required checks run while its independent review does.
- When a fix touches saving, write its before-and-after tests for failed writes, restarts, and edits from another
  window first.
- Apply these rules from the first pull request. Give every squash merge an explicit commit title and body, since a
  generated body can fail the attribution check (#864): GitHub adds a `Co-authored-by` line for each commit author
  other than the merger, such as the coding agent (#1560). `merge_pull_request` takes `commit_title` and
  `commit_message`; auto-merge takes none, so use the former. Run one local test command at a time on a machine, since
  timing-sensitive tests fail under load. A pull request that reaches the round limit in
  [review-prompt.md](review-prompt.md) stays open as a draft until it is cut or split, with its blocker noted on it
  and on the batch issue.
- Test the failing case and the nearby cases that already work on `main`, so that a fix keeps the behavior around it.
- Check the files and dependencies a fix needs against the files the batch must not edit before starting it, and
  again whenever a revision changes a data contract.
- Use code, not a model, for any step a rule can decide: parsing, matching, numbering, dates and periods, sorting,
  counting, and formatting. Where a fix adds or keeps a model call, say in its pull request what language
  understanding the call needs that code cannot supply.
- Limit work in flight. When reviews keep finding the same kind of failure, open no new pull requests until the open
  ones are finished.

### The `punchlist` program (#1739)

`npm run cli:build` builds `dist-cli/punchlist.mjs` and the `host.mjs` it starts, together, so they share one catalog.
Run it with Node 22 (`node dist-cli/punchlist.mjs --help`). The program connects to the host on this PC as an outside
client, so the build turns `desktop.outsideAccess` on for these two files only; the control file's default stays off.
Command names, flags and help come from the typed-name table (`src/app/typedNames.ts`) and the catalog's input
schemas; `src/cli/positionals.ts` lists the words each entry takes after its name. A flag the command does not take, or
a flag with no value, is a usage error (exit 2) and nothing is sent. `--format json` prints `{ok, command, deal, data}`;
a refusal prints `{ok:false, error:{code, message, fix}}`. The exit code is 0 when done, 1 when refused or failed, 2
when used wrongly and 3 when a big action waits for `--approve <receipt>`; a receipt can be approved by a later run
until `limits.receiptMinutes` has passed. At a terminal the stages of a big action are answered on the same connection
instead, and deleting a deal is answered only there. `open <deal>` saves the deal's id in `cli.json` in the install
home, and a deal's list number is kept in the append-only `deal-numbers` folder there (each change is a whole file
published once with a link, so runs at the same moment never share a number); `login` reads the key from a hidden prompt (shown on stderr) or a pipe. With the ChatGPT account service,
`login --sso` starts the account sign-in and prints its link, and `login --callback` reads the address the browser ended on
(from the same prompt or a pipe) to finish it; the account is kept in the host's memory only.
Run `npx vitest run tests/cli tests/desktop/cli.test.ts`; the second file builds the program and runs it as separate
processes against a started test host.

Run `npx vitest run tests/cli/northProvider.test.ts tests/cli/openaiProvider.test.ts` for the built program's
provider routes and retries. The tests use the shipping build with provider settings in temporary copies, fake
credentials, existing stand-ins, and loopback HTTPS. They use OpenSSL to make temporary test certificates.

The end-to-end proof is `npx vitest run tests/desktop/cliProof`. Each file builds the program with a scripted stand-in
model (`tests/cli/proof/standIn.ts`, put in at build time by `buildCli(dir, { standIn })`) and runs every command as
a separate process in a fresh install folder: sign-in, a deal over a data room, a checklist, checks, findings, a
2,376-question Q&A log, drafting, conversations, exports, the memo, document families, and two PCs whose shared folders
meet in 120 conflicts. `cliProofGuard.test.ts` fails when a public typed name has no scenario and no stated reason.
The proof needs LibreOffice for the workbooks; nothing in it calls a real model or service.

### Local socket transport probe (#1739)

Run `node scripts/socket-test-build.mjs` and
`npx vitest run tests/desktop/localSocket.test.ts tests/desktop/socketFrames.test.ts`.
Run `node scripts/host-build.mjs` to build the test host and `npx vitest run tests/desktop/hostConnect.test.ts`
to test starting and attaching to it. The desktop jobs run these builds and suites.
Run `npx vitest run tests/desktop/hostLifecycle.test.ts tests/desktop/hostWork.test.ts` to exercise retirement,
unattended work, and recovery using temporary homes. These suites use a private host fixture with an injected clock
and a separate control socket for service barriers. The desktop jobs install LibreOffice before running Vitest.
Run `npx vitest run tests/app/actionConfirmation.test.ts tests/desktop/hostConfirmation.test.ts` for the hosted
catalog policy, receipts, operation controls, and both transports. The connector suite builds its own enabled
and default-off host and connector. Both desktop jobs check their Vitest JSON report for skips and require a
passing discovery test, inherited receipt approval, the portfolio Undo, and all four detach cases.

Run `npx vitest run tests/host/signInShared.test.ts` to exercise `SignIn`, `TeamFolder`, and `Model` over the local
socket. The fixture builds an outside-enabled test host and uses inherited IPC for the desktop-side model request.
It uses a loopback control socket and a stand-in key probe, so it needs loopback listening but no model credentials.
The test connector stands in for the CLI runner. The runner's hidden key prompt and stdin handling are separate work.

Run `npx vitest run tests/scripts/uiOperationSymbols.test.ts` to verify catalog and shell recognition.
Run `npm run desktop:test` for the built-window setup, Settings, folder replacement, and close cases.
`npm run desktop:signin` exercises the provider sign-in window. Both desktop jobs run these checks and
`tests/desktop/windowClose.test.ts`. Use Xvfb for the desktop runners on Linux without a display.

Run
`npx vitest run tests/app/hostReplica.test.ts tests/app/hostReplicaValidation.test.ts tests/desktop/hostEcho.test.ts`
to verify the view publisher, replica, and two private test peers.

After `npm run desktop:build`, run `node tests/desktop/hostPaint.spec.mjs` for deterministic compositor and
editor checks. The fixture requires Node.js 22.18 or later on the Node 22 release line for direct TypeScript imports.
On Linux without a display, prefix the command with `xvfb-run -a`. Use `--suppress-delivery` to verify the
missing-update failure or `--hide-glyphs` to verify the invisible-text failure. Use `--timing` for the paired
ordinary and focused comparison on matched hardware. Use `--trace-dir <folder>` to save the User Timing marks
and compositor screenshots for inspection.
The probe times cold deal-open to the first compositor screenshot containing the Q1 text. Each run measures
40 warmed updates and a burst of eight, using screenshots of the actual text span as glyph references. The
display frame interval is the median of the measured renderer's compositor BeginFrame intervals from the same
run. Use the baseline interval for each matched ordinary or focused comparison. The optional `--app-dir`
supplies the desktop bundle and package for the fixture. Both fixture renderers are built from this checkout.
Run `npx vitest run tests/desktop/windowsPipeAccess.test.ts` to check the restriction script on any OS.
The Windows job proves remote denial by checking that the live pipe has a protected DACL and that an explicit
read/write deny for the Network SID (`S-1-5-2`) precedes the current-user allow. It checks that the DACL grants
access only to the current user and attempts a connection from a temporary local account.
On Windows the host restricts the pipe to the current user right after it listens
(`src/host/windowsPipeAccess.ts`, Windows PowerShell and .NET). It drops any connection made before that finishes.

For the Windows access checks, start the listener in PowerShell and keep it open.

```powershell
node out/socket-test/localSocketProcess.mjs host '\\.\pipe\punchlist-probe'
```

On the target, run the access probe as the listener's user and then in a terminal signed in as a different local user.

```powershell
.\tests\desktop\localSocketAccess.ps1 -Name punchlist-probe
.\tests\desktop\localSocketAccess.ps1 -Name punchlist-probe -ExpectDenied
```
