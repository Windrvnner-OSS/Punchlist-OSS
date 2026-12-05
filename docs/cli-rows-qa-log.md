# Q&A log command rows (#1739)

| Typed name | Catalog entry | Input | Output | Exposure |
|---|---|---|---|---|
| `mark questions <numbers> seen` | `MarkQuestionsSeen` | Deal and question IDs | `null` | Desktop and MCP |

Marking a question seen changes only local preferences, with no destructive write.
`tests/app/qaSeenMark.test.ts` covers marking Q4 and Q9, leaving Q7 unchanged, and a later update restoring the marks.

Example: `mark questions 4 9 seen`.

| Typed name | Catalog entry | Input | Output | Exposure |
|---|---|---|---|---|
| `log --retry` | `RetryQaLog` | Deal ID | Update outcome (no journal handle) | Desktop and MCP |

`log --retry` replaces the current wait and starts a fresh attempt. It is a write that needs no confirmation.
The update is not journaled, so the general operation retry cannot take it.
`tests/app/qaLogWatch.test.ts` covers the public catalog action replacing a waiting retry.

| Typed name | Catalog entry | Input | Output | Exposure |
|---|---|---|---|---|
| `log` | `QaLogStatus` | Deal reference | File, last write, update state and pending placements | Desktop and MCP |
| `log --folder <path>` | `SetQaLogFolder` | Deal, folder path and optional log name | Undo handle | Desktop and MCP |
| `log --adopt <path>` | `KeepImportedLog` | Deal and spreadsheet path | Adopted file path | Desktop and MCP |
| `place edits` | `PlaceKeptEdit` | Deal and file, hash and row choices | Update outcome | Desktop and MCP |

`log` is read-only. The other entries write without a separate confirmation.
A placement can also use `new` for a new row or `leave` to keep an edit in the archive.
`tests/app/qaLogCommands.test.ts` exercises these entries through the hosted catalog.

| Typed name | Catalog entry | Input | Output | Exposure |
|---|---|---|---|---|
| `import questions --preview -f <path>` | `PreviewQaImport` | Deal, spreadsheet path, choices and page | Preview identity, worksheet list, layout source and paged import outcomes | Desktop and MCP |
| `import questions -f <path>` | `ApplyQaImport` | Deal, spreadsheet path and preview identity | Counts, skipped rows and Undo handle | Desktop and MCP |
| `undo imports --preview` | `PreviewUndoLastImport` | Deal, optional import handle and page | Import handle and paged outcomes, including questions changed since | Desktop and MCP |
| `undo imports` | `UndoLastImport` | Deal and import handle | Undo operation ID | Desktop and MCP |

Previews are read-only. Apply and Undo require confirmation.
`tests/app/qaImportCatalog.test.ts` exercises the hosted catalog from preview through apply and Undo.

| Typed name | Catalog entry | Input | Output | Exposure |
|---|---|---|---|---|
| `import issues --preview -f <path>` | `PreviewIssuesList` | Deal, path and page | List number, paged points and destinations, waiting count | Desktop and MCP |
| `import issues -f <path>` | `ApplyIssuesList` | Deal and path | Counts, result message and Undo handle for a write | Desktop and MCP |
| `remove issues <list>` | `RemoveIssuesList` | Deal and list number from Findings or preview | Removal confirmation and Undo operation ID | Desktop and MCP |

Preview is read-only. Apply writes without a separate confirmation. Removal is destructive and requires approval.
`tests/app/issuesListCatalog.test.ts` covers the hosted scenarios for all three typed invocations, including a
500-point preview, points waiting on conflicts, a queued destination change, repeat imports and Undo.

## Built CLI scenarios

Run these against a seeded deal through the built CLI when the CLI runner is available. The hosted tests above
exercise the catalog entries now. The built runner must also verify typed routing, confirmation, and receipts.

| Invocation | Expected result |
|---|---|
| `mark questions 4 9 seen` | Clears Changed for Q4 and Q9 on this PC only. A later log edit marks them again. |
| `log --folder <folder>` | Creates the first log in the typed folder and returns an Undo handle. |
| `log --adopt <file>` | Links an existing spreadsheet. Refuses a file already linked to another deal. |
| `log` | Shows the linked file, last update, wait state, and any pending placement file names and hashes. |
| `log --retry` | Starts a fresh attempt while the busy log is waiting. |
| `place edits` | Accepts the file, hash and offered row from `log`. Refuses stale file and hash choices. |
| `import questions --preview -f <file>` | Pages all 2,000 outcomes, including 120 waiting rows, without changing the repository. |
| `import questions -f <file>` | Confirms the preview identity, imports 1,880 rows, and returns an Undo handle. |
| `undo imports --preview` | Pages the changes for the last import and identifies questions changed since it. |
| `undo imports` | Confirms and reverts the named import. Refuses a handle superseded by a later import. |
| `import issues --preview -f <file>` | Pages all 500 points and destinations without attaching the source. |
| `import issues -f <file>` | Imports unblocked points and returns Undo. A repeat makes no new changes. |
| `remove issues <list>` | Confirms removal using the list number from preview or Findings and returns Undo. |
