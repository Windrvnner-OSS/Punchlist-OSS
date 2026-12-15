# Punchlist

Punchlist is a Node.js command-line program for deal due diligence. It checks data room documents against the master
checklist and cites supporting sources. The tests use stand-ins for model services and temporary local and shared
folders.

CLAUDE.md and AGENTS.md contain the same text for different coding tools. Change both together.

## Where to look

Start with these documents:

- [README.md](README.md) describes what the app does.
- [docs/development.md](docs/development.md) covers setup, scripts, the code layout, test hooks, and how issues and pull requests work.
- [docs/architecture.md](docs/architecture.md) explains how the app works, including how to add a command.
- [docs/requirements.md](docs/requirements.md) lists what you need to run the program.
- [docs/decisions.md](docs/decisions.md) lists the decisions in force.
- [docs/design.md](docs/design.md) describes the terminal commands and output.
- [docs/linking-design.md](docs/linking-design.md) describes the parts, not yet built, of the design that links checklist items to findings and Q&A questions.
- [docs/blackline-provenance-design.md](docs/blackline-provenance-design.md) describes when a blackline is a main
  source (built).
- [docs/review-prompt.md](docs/review-prompt.md) is the adversarial review prompt for every pull request.
- The repository's **Issues** tab tracks every bug and every planned feature. The planned features make up the Build list.

## Commands

Use Node.js 22 and LibreOffice. A plain test run skips the tests that require LibreOffice if it is missing.
`check:all` requires LibreOffice, Impress, and Calibri or Carlito (see `docs/development.md`).

```sh
npm ci                                      # install dependencies and the pre-commit hook
npx tsc -p . --noEmit                        # type-check
npx biome lint --diagnostic-level=error .    # lint (errors block commits)
npx vitest run [path/to/file.test.ts]        # unit, backend, host and end-to-end tests, or one file
npm run check                               # static checks and the test suite
npm run cli:build                           # build punchlist.mjs, its host, worker and meaning models into dist-cli/
npm run check:all                           # local gate with LibreOffice and test reports
npm run e2e:live                            # live tests on the real model (paid), only when asked for
npm run ai:check -- <openai|claude|north>     # live model check, only when asked for
```

- `npm run check` takes several minutes. Re-run a timing-sensitive file on its own before treating a failure as real.
- CI runs static checks, twelve unit shards, a Linux confirmation check and sixteen Windows parts for
  named-pipe authorization and Windows path handling. The required checks are `check`, `cli-windows` and
  `pr-body-attribution`.
  A local `check:all` is optional.

## Code

- **The command line is the app** (#1735). `src/cli` parses arguments and formats results. It sends commands to
  `src/host`, which owns the active folder runtime and its Store. Business rules and selectors live in `src/app`
  or `src/backend`. Services and storage reach the Store through `src/ports`. Each public command has a typed name
  in `src/app/typedNames.ts`, a catalog policy and tests for the correct caller-facing behavior (#1739).
  The frontend is a pane of glass: it only calls public CLI commands and shows what they return, and holds no
  operation logic of its own.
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
- **No tuning to the test set.** Every prompt change stays general to any deal and any parties. A prompt never
  contains company names, item numbers, topics or examples drawn from the sample data room or any test data.
  A fresh-context reviewer checks every prompt change for this before it merges.
- **Reuse before building.** Reuse an existing command, workflow, or service before adding another one, and name
  what you reused.
- **Keep it simple.** Use the plain approach and the tools already in the app. Use LibreOffice, found by the one
  search in `src/backend/soffice.ts`, for spreadsheet and document conversions. Take dependencies only from npm or
  GitHub.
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
- **No error is thrown away.** A caught error is never dropped or swapped for fixed text. Keep the provider's name,
  the model id and the provider's exact error text in CLI output, errors, logs and the failure log. Only UI screens,
  never the CLI, may show a tidier, simpler message in its place, and the real error is still kept.
  Wrap a caught error with `chained` and ignore one only with `expected` (the one named kind) or `noted`
  (`src/domain/errors.ts`, `src/ports/errorNotes.ts`). A lint rule (`scripts/grit/keep-the-error.grit`) fails the
  build on a catch that names no error, never uses it, or throws a new error without it as the `cause`.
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
  merge. Every commit a branch adds is written and committed under the contributor's identity, the relay identity of
  the Codex runs, or GitHub's own identity for the merge from `main`: GitHub adds a `Co-authored-by` trailer to a
  squash merge for each other commit author, and a trailer on `main` cannot be removed (docs/development.md).
  `scripts/check-attribution.mjs` (part of `npm run check`) enforces this for tracked files, the branch's commit
  messages and the identities of the branch's commits.

## Code Review Rules

Every review of a pull request, by any tool, applies these as well as the prompt in
[docs/review-prompt.md](docs/review-prompt.md), which holds the full checklist and the blockers.

### Provider spec

- A provider the tests can exercise is built to what the tests prove. Every other provider is built to the exact
  published specification of its organization or developer. The review checks the code that calls each supported
  provider against that provider's published API reference, and links the pages. Compare requests, tool calls
  (including parallel tool calls), structured output, streaming, error and cut-off signals, and rate limits. A spec
  feature the code ignores, or a fallback used where the spec offers the native feature, blocks the merge. A
  fallback is fine where the spec lacks the feature, with the page cited. Missing live access to a service is never
  a reason to skip the check.

### Proven tools

- A change that adds or changes a design (a command, a workflow, a provider adapter) is compared as a whole with
  proven tools, not only the diff with its plan. A departure with no recorded decision blocks the merge.

### Review table

- Every review ends with a table with three columns: what the proven tool or the spec does (with its source link),
  what our code does (file and line), and match or not. A review without the table does not count.

## Secrets and the model key

- The Claude API key for live tests lives only in the git-ignored `.env` file, as `PUNCHLIST_AI_KEY=…`. Never print
  it, commit it, zip it, or put it in any output. Other tools and test runs never read `.env` or anything under
  `~/.config/`.
- Only `npm run e2e:live` (sets `PUNCHLIST_LIVE=1`) and `npm run ai:check` use the key;
  every other run ignores it. Never export `PUNCHLIST_LIVE=1` in a shell. Never export `PUNCHLIST_AI_CHECK` in a
  shell either: with it set, every plain test run includes the paid AI check (`vitest.config.ts`). `npm run ai:check`
  reads `.env` only for the Claude backend. Live runs make paid calls, so they are rare. Only the live tests default to
  the configured `models.fast` for every tier, with `PUNCHLIST_LIVE_ROUTING=1` for the full document pipeline.
  A real run always uses each tier's own model.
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
- The app may update its own AI-written content when documents change, and `undo` restores the earlier text.
  The app closes a gap or a finding itself when an answer settles it, shows what settled it, and the person can
  undo it. A person decides anything that changes their own edits or reviews,
  except the deal memory, which the key-information lookup and the working agents may change and `undo` restores. Big actions, including
  deletes, require approval first and keep their `undo`.
  Deleting a deal asks twice and has no `undo`.
- Command output and help use en-US. Keep the user's source text verbatim. Screens name services through the control
  file; CLI output, errors and logs keep the provider's name and the model id.
- Research prior art and follow patterns from proven products.

## How decisions are made

- Read the README and `docs/decisions.md` before changing anything. Check `docs/decisions.md`, `docs/architecture.md`,
  and the code before proposing anything, and say what already exists. Follow settled decisions without reopening
  them and cite where they are recorded. Ask only when a genuine choice about scope, taste, or trade-offs remains.
- Nothing is reported, merged, or called done unless it is verified in the code and, where it runs, by running it.
  A finding that is unverified or inferred is verified, or fixed, before it is reported.
- Check claims before making them. File a bug only once it is reproduced on the current build. Close a bug for
  retired behavior as not planned, with the label `no longer applies`.

## Documentation and decisions

- All documentation is Markdown in this repo, never in hosted document tools, web pages, or spreadsheets. Docs describe the app as it is now; how it got there lives in issues, pull requests, and git history.
- Record only what is decided in `docs/decisions.md`. Use one or two present-tense lines and cite the issue or pull
  request, for example: "A deleted question’s number is never reused." Put the reasoning in the
  issue or pull request, not in the decision.
- Issues, comments, pull requests, and docs never attribute a decision or ask to anyone and never date a decision.
- A changed decision replaces its line in place, here and in the other docs. Old plans are not kept.
