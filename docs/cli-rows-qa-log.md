# Q&A log command rows (#1739)

| Typed name | Catalog entry | Input | Output | Exposure |
|---|---|---|---|---|
| `mark questions <numbers> seen` | `MarkQuestionsSeen` | Deal and question IDs | `null` | Desktop and MCP |

Marking a question seen changes only local preferences, with no destructive write.
`tests/app/qaSeenMark.test.ts` covers marking Q4 and Q9, leaving Q7 unchanged, and a later update restoring the marks.

Example: `mark questions 4 9 seen`.
