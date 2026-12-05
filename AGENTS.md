# Punchlist

Punchlist is a Windows desktop app for deal due diligence. It checks data room documents against the master checklist
and cites supporting sources. It uses TypeScript, Preact, Node.js, and Electron. The browser build uses mock services
so development and testing can run without model credentials, OneDrive, or Windows.

CLAUDE.md and AGENTS.md contain the same text for different coding tools. Change both together.

## Where to look

Start with these documents:

- [README.md](README.md) describes what the app does.
- [docs/development.md](docs/development.md) covers setup, scripts, the code layout, test hooks, and how issues and pull requests work.
- [docs/architecture.md](docs/architecture.md) explains how the app works, including how to add a command.
- [docs/requirements.md](docs/requirements.md) lists what you need to run the Windows app.
- [docs/decisions.md](docs/decisions.md) lists the decisions in force.
- [docs/design.md](docs/design.md) describes how the app looks. Read it before you work on any screen.
- [docs/linking-design.md](docs/linking-design.md) describes the parts, not yet built, of the design that links checklist items to findings and Q&A questions.
- [docs/facts-design.md](docs/facts-design.md) describes the deal facts record, not yet built (#67).
- [docs/deal-screen-design.md](docs/deal-screen-design.md) holds the mock-up and screens, not yet built, of the rebuilt deal screen.
- [docs/review-prompt.md](docs/review-prompt.md) is the adversarial review prompt for every pull request.
- The repository's **Issues** tab tracks every bug and every planned feature. The planned features make up the Build list.

## Commands

These commands need Node.js 22, Google Chrome at `/usr/bin/google-chrome`, and LibreOffice at `/usr/bin/soffice`.
Tests that need LibreOffice are skipped when it is missing, except under `npm run check:all`, which checks LibreOffice
first and fails without it. `check:all` also needs LibreOffice Impress and Calibri or Carlito (docs/development.md).

```sh
npm ci                                       # install dependencies and the pre-commit hook
npx tsc -p . --noEmit                        # type-check
npx biome lint --diagnostic-level=error .    # lint (errors block commits)
npx vitest run [path/to/file.test.ts]        # unit, backend, and end-to-end tests, or one file
npm run check                                # static checks and unit tests
npm run build                                # build into dist/
npm run browser -- --jobs 2 [suites]         # browser suites against dist/ on port 4178 (set PUNCHLIST_PORT to change it)
npm run check:all                            # everything CI runs, including the desktop app, on this machine
npm run e2e:live [-- tests/e2e/live-agent.test.ts]  # live tests on the real model (paid): only when asked for
npm run ai:check -- <openai|claude|north>    # the AI check on a live service, with the key in PUNCHLIST_AI_KEY: only when asked for
```

- `npm run check` takes about 10 minutes. Timing-sensitive tests fail on a busy machine (for example, `tests/e2e/split.test.ts` occasionally; see #131). Re-run a failing file on its own before you treat the failure as real. The browser runner automatically re-runs a suite that fails under load, this time on its own with no other suites running.
- CI on GitHub runs the steps of `npm run check:all` as parallel jobs on every pull request and push to `main`. Its
  required checks (`check`, `desktop`, `browser (1)` to `browser (4)`, and `pr-body-attribution`) are the test gate for
  merging (`desktop-windows` also runs but does not gate it); a local `npm run check:all` is optional. Start or
  re-run the workflow on GitHub whenever it helps. Run `npm run package` only when every test passes.

## Code

- **The command line is the app. The window is a pane of glass.** The only actions come from the command line
  (#1739). `src/ui` only shows state, sends commands, and calls `src/app` functions. It
  makes no AI or model calls and holds no business rules, data transforms, retries, or persistence (no `localStorage`
  or IndexedDB), and it doesn't decide which items a list shows, how they are grouped, or what is counted. Those live
  in `src/app` (commands, selectors in `src/app/state.ts`, and workflow functions) or `src/backend`, reaching storage
  and services only through `src/ports`, so that every workflow can run without a window. The UI never imports the
  backend, adapters, desktop, or shell. Formatting a value for display, and screen-only state such as focus, an open
  menu, or scroll position, stay in `src/ui`. New or changed UI code that breaks this is a review blocker.
  Every screen action and display is a public command, named in `src/app/typedNames.ts` and listed in
  `tests/app/coverage/`; a test fails when they disagree (#1739).
  `npm run check` fails on forbidden UI imports, service or repository access, browser storage, cookies, the Cache
  API, and network calls, and on timers, list work, loops, length limits, dates, and patterns in screens. Each one is
  listed line by line in `scripts/pane-of-glass-baseline.json` with an open issue or a verified decision
  (`scripts/check-pane-of-glass.mjs`). Fix small problems even when the baseline lists them. Review still covers
  what the check cannot see (docs/development.md).
- **Readable code.** Every change must be easy for a person to review on GitHub. New or changed code that breaks the
  rules below is a review blocker, just like lost work or a crash.
  - Put one statement on each line, and keep lines to 120 characters at most, comments included.
  - Keep new functions to about 60 lines and files to about 500. Don't grow a function that is already past that limit; add a named helper instead.
  - Names say what a thing is. Use single-letter names only in short lambdas and loop counters.
  - Put a new special case in its own named helper, with a comment that names its decision or issue, rather than adding another branch to a long function.
  - Copy nothing (share the code instead), and leave no dead code (remove it). Comment anything that isn't self-explanatory.
  - Lines that a change touches follow these rules. The formatter stays off.
  - `npm run check` lists changed lines over 120 characters, too-complex functions the branch changed anywhere, new
    functions over 60 lines, and files over 500 lines the branch made longer, compared with the branch's merge base
    with `main` (`scripts/check-readability.mjs`). It does not fail on them.
- **Fix small problems right away.** Fix them wherever they are found, in the current or a small follow-up pull
  request. Never dismiss them as pre-existing or out of scope. File an issue only for a problem too large to fix
  now, and check for duplicates first.
- **Code before a model.** Use a model only when the task needs language understanding: reading free text, judging
  meaning, drafting. Parsing, matching, numbering, dates and periods (a question number "Q1" versus a quarter "Q1
  2026"), sorting, counting, and formatting are done in code, with tests at deal scale. Never ask a model to decide
  something a rule can decide, and never show a model identifiers (such as question numbers) that its prose could
  then be confused with; give it neutral handles (a record's permanent id) and map them back in code. A
  model's answer is a proposal that code checks against the data. Even inside an AI feature, do everything around the
  model call in code (selecting, matching, formatting, validating), so the model service does as little as possible.
- **Reuse before building.** Rework an existing screen, dialog, component, or piece of code rather than building something new, and name what you reused.
- **Keep it simple.** Use the plain approach and the tools already in the app. LibreOffice ships with the app, and spreadsheets go through it. Take dependencies only from npm or GitHub.
- **Do the simplest thing that meets the ask.** Treat the file as the source of truth, as its own
  application shows it: never change, repair, normalize, or reinterpret content handed to the app, and never guess.
  Use plain code before a model call. Build nothing beyond the person's stated requirements or a recorded decision
  in docs/decisions.md. Skip speculative edge cases, options, and fallbacks. For example, the Q&A import lookup
  finds the question with the same number, exact text and sender, else the one with the exact text and sender.
  A row or question naming no sender matches any sender, the same sender first. The lookup never matches by
  similar words. For a row that matches neither way, the preview suggests a question with the same words apart
  from capitals, spacing and punctuation, used only once the person accepts it.
  Each score, threshold, fallback, or text normalization needs a recorded decision that asks for it.
  `npm run check` lists the added lines that name a guess (`scripts/check-readability.mjs`). It does not fail on them.
- **Requirements trace to the person's stated requirements or a recorded decision.** Use docs/decisions.md for
  recorded decisions. An issue or acceptance criterion is not a requirement on its own. Build only for the inputs
  the app receives: Excel Q&A logs, checklists in the formats listed in docs/decisions.md, and documents in the
  deal folder.
- **Start without existing data.** Add no compatibility, backfill, or migration code for pre-release data.
  Keep the schema version gate (docs/decisions.md, #1119).
- **Retry failed AI calls quietly.** Retry retryable failures and empty replies before showing an error, up to
  twice by default. The control file sets `limits.aiRetries`. An unreachable service follows its own recovery path.
- **Send deal PDFs whole for AI analysis.** Send the original file so the model can read the pages directly.
  See docs/decisions.md for the planned handling of PDFs that the model service refuses as too large (#119) and the
  current checklist import behavior.
- **Never assume a limit that isn't real.** The model reads whole files, so no arbitrary cap (pages, documents, sizes,
  words, counts) limits what it reads: its input limit and the existing batching decide, and a cap needs a service
  refusal or a decision behind it. Unless a decision says so, nothing is marked unreadable or dropped from a check or
  search that the model can read, and a failed read is retried, never saved as "no text".

## Commits and pull requests

- Never commit or push directly to `main`.
- Do each task on its own new branch (for example, `feat/short-description`) and open a pull request into `main`.
- Merge a pull request only after its adversarial review and once the required GitHub checks pass on its latest
  commit, following the merge order. Squash-merge it on GitHub, then delete its branch.
- Bringing a pull request up to date with `main` is not a change and needs no new review. Only hand-resolved
  conflicts or new commits to the pull request's own changes do.
- If a pull request makes existing documentation inaccurate, update the affected documentation in that pull
  request before merging.
- Before merging, require an independent adversarial review for the smallest fix, bugs, oversights, and weak tests.
  Every reviewer, whatever the tool, uses [docs/review-prompt.md](docs/review-prompt.md).
- No attribution anywhere in the repo: code, docs, commits, pull requests, and issues never say who asked for,
  decided, or said something (names, "the owner wants", "the maintainer asked", quotes of the user, or notes that
  carry a person and a date) and carry no AI attribution trailers. Product terms and data fields such as `owner` are
  fine. State decisions plainly ("Decision: X"). Attribution blocks a merge, like lost work.
  `scripts/check-attribution.mjs` refuses a role credited with a decision ("the owner wants") and any email address
  other than an example or no-reply one, in tracked files, the branch's commit messages, and the text each branch
  commit adds.
- Clean contributions: everything written to GitHub (issues, comments, pull requests, reviews, commit messages,
  docs, and code comments) follows ordinary open-source hygiene. It carries no personal information, no internal or
  private links, no references to non-public systems or services, and no text copied from third-party documentation.
  Wording stays provider-neutral, since the app supports several model providers. Changes are described in technical
  terms. A breach blocks a merge, like attribution.
- Commit at each natural stopping point. Each commit has about 100 changed lines at most, an accurate plain-English message, and `(#N)` for its issue. A pull request that fixes a bug or finishes an item says `Fixes #N`.
- Every issue fills in its template in full (`.github/ISSUE_TEMPLATE/`), sets its issue type, and carries its type
  label (`bug` or `build list`), a severity label, its area labels, and its status label, as in
  docs/development.md. A batch uses the Batch template: its fixes are sub-issues, listed as plain bullets, never
  checkboxes.
- Use the contributor's own Git identity for commits. No AI-tool trailers, "Requested by" headers, or links to an
  AI chat, session, project, or thread appear in commits, pull requests, issues, or comments. A coding tool's plain
  "Generated with" footer (the tool's name, with at most a link to its product page) is allowed and never blocks a
  merge. A coding agent may be a commit's author but never a `Co-authored-by` trailer: GitHub adds one to a squash
  merge for each other commit author, so a squash merge sets its own message (docs/development.md).
  `scripts/check-attribution.mjs` (part of `npm run check`) enforces this for tracked files and the branch's commit
  messages.

## Secrets and the model key

- The Claude API key for live tests lives only in the git-ignored `.env` file, as `PUNCHLIST_AI_KEY=…`. Never print
  it, commit it, zip it, or put it in any output. Other tools and test runs never read `.env` or anything under
  `~/.config/`.
- Only `npm run e2e:live`, `npm run desktop:live` (both set `PUNCHLIST_LIVE=1`), and `npm run ai:check` use the key;
  every other run ignores it. Never export `PUNCHLIST_LIVE=1` in a shell. Never export `PUNCHLIST_AI_CHECK` in a
  shell either: with it set, every plain test run includes the paid AI check (`vitest.config.ts`). `npm run ai:check`
  reads `.env` only for the Claude backend. Live runs make paid calls, so they are rare. Claude sends every tier to
  Haiku by default. `PUNCHLIST_LIVE_ROUTING=1` routes each tier to its configured Claude model.
- A pre-commit check (`scripts/check-secrets.mjs`) blocks keys and `.env` files; with `--all` (CI) it also scans
  the text each branch commit adds.
- The end user manages security around the app (network, sign-in, and devices). Don't over-engineer it. The app's own basics still hold: no secrets in the repo, careful input handling, robust error handling, and self-recovery.

## Product rules

- Lost work comes first. Anything that can lose what a person typed or chose is fixed before anything else. So is
  anything the app silently drops, skips, caps, truncates, alters, or marks unreadable in what it reads, and any
  failed read saved as "no text".
- Use all the data. Keep and use every available signal. Never silently discard evidence. When evidence disagrees,
  the document wins.
- Settle cases the app can resolve from the available evidence without asking for input. Decisions about deal
  records follow the next bullet.
- The app may update its own AI-written content when documents change, and keeps the earlier text so nothing is lost.
  A person decides anything that resolves or closes a record, and anything that changes a person's own edits or
  reviews. Big actions, including deletes, ask first in the app's own confirmation dialog and keep their **Undo**.
  Deleting a deal asks twice and has no **Undo**.
- Screens carry no explainer or helper text; explanations go in tooltips. Use en-US throughout.
- The look follows Perplexity, Harvey, and Apple, in glass: no generic AI look and no thin full-height lines down a left edge. Match the existing screens and never regress them.
- Research prior art and follow patterns from proven products.
- Add no new screens while the UI is being rebuilt. Mock up every change that touches a screen in dark and light
  at 1280x736 and 1024x640 before implementation. Check both sizes and themes by script and by eye.

## How decisions are made

- Read the README and `docs/decisions.md` before changing anything. Check `docs/decisions.md`, `docs/architecture.md`,
  and the code before proposing anything, and say what already exists. Follow settled decisions without reopening
  them and cite where they are recorded. Ask only when a genuine choice about scope, taste, or trade-offs remains.
- Nothing is reported, merged, or called done unless it is verified in the code and, where it runs, by running it.
  A finding that is unverified or inferred is verified, or fixed, before it is reported.
- Check claims before making them. File a bug only once it is reproduced on the current build. Close a UI bug whose element no longer exists as not planned, with the label `no longer applies`.

## Documentation and decisions

- All documentation is Markdown in this repo, never in hosted document tools, web pages, or spreadsheets. Docs describe the app as it is now; how it got there lives in issues, pull requests, and git history.
- Record only what is decided in `docs/decisions.md`. Use one or two present-tense lines and cite the issue or pull
  request, for example: "A finding's stripe is red while it is open and gray once closed." Put the reasoning in the
  issue or pull request, not in the decision.
- Issues, comments, pull requests, and docs never attribute a decision or ask to anyone and never date a decision.
- A changed decision replaces its line in place, here and in the other docs. Old plans are not kept.
