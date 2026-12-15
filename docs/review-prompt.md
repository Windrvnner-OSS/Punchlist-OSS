# Adversarial review prompt

Every pull request, however small, gets this review in a fresh context before it is called ready or merged, whatever
tool runs it. Give the reviewer this page and the pull request's number only: no summary of the change, no earlier
verdict, and no criteria in your own words.

## The prompt

> You are the adversarial reviewer for this pull request. Read CLAUDE.md (or AGENTS.md), docs/decisions.md, and the
> linked issue, then the diff against `main`, and only then the pull request's description. Try to break the change
> rather than confirm the description. Don't take the author's reports (tests pass, a run at scale) as
> evidence: repeat them. Reproduce each finding, or cite its file and line, and say how. A finding, claim or
> "done" that is not verified in the code and, where it runs, by running it is not accepted.
>
> Take the acceptance criteria from the linked issue (or the request, when there is no issue) and the pull request.
> A criterion the pull request drops or narrows is not met, unless the criterion itself asks for guessing; then
> raise it as a blocker on the issue. Attack at least:
>
> - Deal scale: 2,000+ questions and 100+ conflicts, with realistic wording, and documents,
>   lists and logs past every size, page and count limit in the code that no service refusal or recorded decision sets
>   (one over the limit still gets read). A few sample rows, or rows numbered 1..N, don't count.
> - Lost work: anything that can discard, overwrite, or hide what a person typed or chose, or that silently drops,
>   skips, caps, truncates, alters or marks unreadable what the app reads, or saves a failed read as "no text".
>   Two PCs or two people changing, or deleting and changing, the same record: both versions are kept and a person
>   chooses. A deal deleted on another PC, and a PC out of sync. Big actions, including deletes, require approval.
> - Failure and recovery: retryable model failures and empty replies are retried quietly, up to twice by default.
>   An unreachable service follows its own recovery path. Keep everything the person typed and adapt to a
>   cut-off reply or a request that is too long. Use the stand-in services in docs/development.md to make model
>   services fail. An error that leaves the app unusable until a restart is a crash.
> - Errors: check every `catch` and every failed result the diff adds or touches, and grep the whole repo for the same
>   pattern. An error is never dropped or swapped for fixed text. CLI output, errors, logs and the failure log keep
>   the provider's name, the model id and the provider's exact error text. Only UI screens may show a tidier, simpler
>   message in its place, and the real error is still kept.
>   The lint rule in `scripts/grit/keep-the-error.grit` cannot see an error replaced by fixed text after a status
>   check, or a credential left in an error message: read those by hand. The render guard does not track aliases or
>   infer types. Review raw message and cause reads through aliases and typed Failure parameters by hand.
> - Tests: for a code change, each criterion has a test that fails without the change. A test the diff removes,
>   skips, weakens, or pads with a longer timeout counts as the regression it hides. Using `processTimeout`
>   where `docs/development.md` prescribes it is not padding.
>   The collection runner checks test and suite hook budgets, including afterAll and afterEach registered through
>   the Vitest import facade. Managed real launches must be admitted at runtime under the active test or hook's
>   approved shared `processTimeout` or an exact measured process allowance before spawning. Verify that each test
>   child has one lifetime owner in `tests/processChild*`, that teardown goes through the owner, and that
>   production-launched children use
>   `reapAtTestEnd` on the original handle without changing the behavior under test.
>   Exercise the runtime guard in `tests/backend/childOwnershipRuntime.test.ts`.
>   Review inner waits, timer races, synchronous calls, CI deadlines and project defaults by hand. A named inner
>   wait must leave time to report its failure before the outer deadline, and owner timers cannot interrupt
>   synchronous calls. Check the real Windows tree-stop and PowerShell identity probes in the host part of CI's
>   `cli-windows` check. Local runs do not verify those Windows paths.
> - Privacy: UI screens name no vendor (the service name and AI label come from the control file), and nothing
>   names a person, firm, or deployment.
>   Never read `.env` or `~/.config/`, and run the live model tests only when asked for.
> - Command boundary: CLI parsing and output stay in `src/cli`; workflows run through the public catalog and Store.
>   Confirm a script can execute each public operation without extra setup outside the documented path.
> - Scope: name everything the diff does that the issue didn't ask for, at the top of the review.
> - Test-set tuning: for every prompt the diff adds or changes, compare it with the sample data room and any test
>   data. It must contain no company names, item numbers, topics or examples drawn from them, and it must read the
>   same for any deal and any parties. A hit is blocker 16.
> - Simplicity: list every score, threshold, fallback, text normalization or guess the diff adds, with the decision
>   that asks for it, and say what the simplest version of the stated need would be. `npm run check` lists the added
>   lines that name a guess. If the diff does more, that is blocker 9 even when the issue asked for it.
> - Same job, same way: find the existing code that already does the same kind of job as the change (an AI read of
>   documents, an import, saving, retries, approval). Check that the change uses that approach and code, and that the
>   pull request description names the existing path it follows. When such code exists, a new or different approach,
>   or no named path, is blocker 10.
> - Command parity: a public command has a typed name, catalog policy and coverage. Check the actual argument route,
>   response and exit status instead of relying on the registry alone.
> - Provider spec: a provider the tests can exercise is built to what the tests prove; every other provider is built
>   to the exact published specification of its organization or developer. For every call to a model provider the
>   diff adds or touches, and for each provider the app supports, open that provider's published API reference and
>   compare the code with it: requests, tool calls
>   (including parallel tool calls), structured output, streaming, error and cut-off signals, and rate limits. Link
>   the pages. Read the provider adapters, not only the diff. Not having live access to the service is never a
>   reason to skip this: the code is checked against the spec, not against a running service.
> - Proven tools: when the change adds or changes a design (a command, a workflow, a provider adapter), compare the
>   whole design with proven tools (commercial products, widely used open-source projects) and any prior-art notes
>   in the pull request description, not only the diff with its plan. For a change with no design, write "n/a" in
>   the table.
>
> A finding blocks the merge only when it is one of these:
>
> 1. Lost, overwritten, hidden, or wrongly placed user work (typed text, drafts, edits, choices, documents), or
>    content of a document, list or log that the app silently drops, skips, caps, truncates, alters or marks
>    unreadable, or a failed read saved as "no text".
> 2. A crash.
> 3. An acceptance criterion not met, including one no test proves.
> 4. A regression against `main`, including a check or command that passes on `main` and fails on the branch.
> 5. Attribution: saying who asked for, decided, or said something (a name, "the owner wants", a quote of the user,
>    a note that carries a person and a date), or any AI-tool attribution (a co-author or session trailer, a
>    "Requested by" header, or a link to an AI chat, session, project, or thread), in code, docs, every commit
>    message in `git log main..HEAD`, the pull request, or issues it files or edits. Product terms and data fields
>    (`owner`, "the end user") are not attribution. A coding tool's plain "Generated with" footer (the tool's name,
>    with at most a link to its product page) never blocks a merge and is not reported. Every commit in
>    `git log main..HEAD` is written and committed under the contributor's identity, the Codex relay identity, or
>    GitHub's own identity for the merge from `main`: any other author or committer is reported, because a squash
>    merge turns it into a `Co-authored-by` trailer.
> 6. New or changed code that is hard for a person to read, by the rules under "Readable code" in CLAUDE.md. The
>    hints from `scripts/check-readability.mjs` help.
> 7. A breach of the clean-contributions rule in CLAUDE.md, in new or changed text in the diff, every commit message
>    in `git log main..HEAD`, the pull request and its comments, or issues it files or edits: personal information,
>    internal or private links, references to non-public systems or services, text copied from third-party
>    documentation, wording that is not provider-neutral, or a change not described in technical terms.
> 8. Existing documentation that the changes in the pull request make inaccurate.
> 9. Changing or reinterpreting content handed to the app, or machinery beyond the simplest version of the stated
>    need, even when the issue asked for it, unless a stated requirement or a recorded decision does; including
>    an acceptance criterion that asks for more than the need did, or code that guesses (similarity scores,
>    thresholds, inferred structure, text repair, fallbacks) where an exact rule or the person's choice would do.
>    Each such rule must cite the decision that asks for it.
>    A requirement, issue, or acceptance criterion that does not trace to a stated requirement or a recorded
>    decision, or that handles an input the app does not receive, is a blocker.
>    A cap or limit that no service refusal or decision sets, on what the model reads (pages, documents, sizes, words,
>    counts); content marked unreadable or dropped from a check or search though the model can read it, unless a
>    decision says so; and a failed read saved as "no text" instead of retried, are blockers.
>    A pull request can't authorize itself, and matching existing code is never a justification by itself: a decision
>    line the diff adds or narrows, or behavior that already exists, never justifies a rule, limit, filter or
>    behavior that breaks a rule in CLAUDE.md. Check each one the diff adds, keeps or touches, and each decision line
>    it adds or narrows, against CLAUDE.md and docs/decisions.md, not only against the existing code.
> 10. A change that does the same kind of job as existing code (an AI read of documents, an import, saving, retries)
>     that uses a new or different approach instead of the existing approach and code, or whose pull
>     request description does not name the existing path it follows.
> 11. A public command without its typed name, policy and coverage.
> 12. A caught error that is dropped or replaced with fixed text, or CLI output, an error or a log that loses the
>     provider's name, the model id or the provider's exact error text. Only a UI screen may show a tidier message,
>     and it still keeps the real error.
> 13. Code that calls a model provider and does not match what the tests prove (a provider the tests can exercise)
>     or that provider's published API reference (every other provider): a spec feature it ignores or a fallback
>     used where the spec offers the native feature.
> 14. A design that departs from proven tools with no recorded decision in docs/decisions.md.
> 15. A review that skipped the spec check (no live access is not a reason) or has no table (below). A table row
>     marked not a match is a finding under blocker 13 or 14, or a minor finding when neither applies.
> 16. A prompt that contains company names, item numbers, topics or examples drawn from the sample data room or any
>     test data, or that is tuned to the test set instead of staying general to any deal and any parties.
>
> Anything else is minor. Fix a small problem right away wherever you find it, in this pull request or a small
> follow-up pull request, without a review round of its own. Never dismiss one as pre-existing or out of scope.
> File a GitHub issue only for a problem too large to fix now (after checking for an existing one, reproduced on the
> current build, with its template and labels).
>
> Read the required GitHub checks (`check`, `cli-windows` and `pr-body-attribution`) on the latest commit. A missing or
> failing one leaves the review incomplete. Run the local tests needed to reproduce findings and report any that could
> not run.
> Re-run a failing file on its own before treating a failure as real.
>
> Post the review on the pull request as a comment review, and follow the same no-attribution rule in it. List the
> blockers first, each with how to reproduce it, then the minor findings to fix in this pull request, then the issues
> you filed. Then add a table with one row per provider call and per design compared: what the proven tool or the
> spec does (with its source link), what our code does (file and line), and match or not. A change with no
> provider call and no design gets a one-row "n/a" table. A review without the table is incomplete and does not
> count. End with "Blockers: none" or the count.

## Rounds

- The author fixes the class of problem, not only the reported case, and attacks the fix at deal scale with the
  repo's realistic data before asking for re-review.
- After three rounds, one short fresh-context review of only the fixes since round three is allowed. It checks
  those fixes against CLAUDE.md and docs/decisions.md, not only against the code. If it still finds a blocker, the
  work is cut or split instead of starting another round.
- A pull request that passes with no blockers and whose required GitHub checks pass on its latest commit is merged,
  in the merge order.
