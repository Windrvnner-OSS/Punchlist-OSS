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
