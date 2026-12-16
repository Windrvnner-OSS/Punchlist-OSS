# Command-line design

The command line is the app today. A graphical interface is in development.

`punchlist` is the public interface.

- `punchlist --version` prints the installed CLI version.
- `punchlist --help` lists the commands.
- `punchlist <command> --help` explains one command's arguments and flags.

A terminal and a script use the same command names, inputs and defaults.

## Names and results

- Each public catalog entry has one typed name in `src/app/typedNames.ts`. A name has at most two words. A noun
  usually works in its singular or plural form.
- Output is plain en-US text. It uses the generic service name from the control file.
- Command help lists the actions, required fields and refusals for the spelling used. For example,
  `close findings` supplies the status and `log --adopt --path <path>` links an existing Q&A log.
- Results keep document and record wording verbatim.
- `open` remembers a deal for later invocations. `--deal` selects a deal for the current command only.
  `open` refuses `--deal`, `--base` and `--file`, including empty values and revision zero.
  A failed read of the saved choice reports the cause and leaves the record untouched.
- A numbered deal never silently points at a different record. If a name is ambiguous, the command returns the
  matches and their identifiers.
- A paginated read says how much is available and accepts `--page`.
- `--format json` writes the structured result. It includes permanent identifiers and revisions where the command
  returns them. Scripts should use those, not match text output.
- In both text and JSON, a failure includes its code, message, fix and every detail field it carries, such as the
  record ID or conflicting versions.
- Exit status: `0` success, `1` refusal or failure, `2` invalid usage, `3` approval required.
- Streams: results, and every `--format json` envelope, go to stdout. Failures and refusals in text, and
  progress lines go to stderr, and so does a `Warning:` line for each draft that is gone (`families`, `docs` of one
  document; JSON keeps the `notice` field and the exit status stays `0`).
  Failures reading or saving the local deal records keep the cause in both formats.
- In either format, a command asks a question (a confirmation, a typed deal name) only when stdin is a terminal and
  a terminal can show it. In text mode it asks on stderr, or on stdout when only stdout is a terminal. With
  `--format json` it asks on stderr only, and stdout carries only the JSON result. If it cannot ask, it prints the
  receipt and exits `3`; deleting a deal, which needs the question, is refused.
- A command that is interrupted prints `Interrupted.` on stderr and exits `130` (Ctrl-C) or `143` (terminate).
- A reader that closes the pipe (`punchlist ... | head`) ends the command quietly with exit status `0`. A write that
  fails for another reason (a full disk) prints one line with the system's error text and exits `1`; the command
  itself had already run.
- A flag is `--name`, `--name=value` or, for the few short ones, one letter (`-f`). A single dash before several
  letters (`-format`) is refused. `--version` works beside any other words.
- A command with conflicting flags or selectors exits with a usage error naming the conflicting choices before
  it runs.
- `calls` reads this PC’s model call log. Use `--run ID`, `--step NAME`, and `--item ID` to filter it.
  An item filter matches calls covering that item, including calls covering several items.
- `conflicts` without a selected deal lists firm checklist conflicts. With a deal, it lists that deal's conflicts
  too.
- Finding reads and `items --standing` show linked questions in `asked`, with their IDs, numbers and statuses.
  Checklist standing also shows each item's section and subsection when it has them.

When a chat gets long, it summarizes older research for the model and keeps the newest result verbatim.
The original evidence remains available to search again. Summary calls appear in `punchlist usage`.
Stop ends tool work in progress and lets the final turn answer from what was found.
A plain `punchlist chats` read polls the Punchlist folder and retries Pending delivery when it is safe to do so.
For a proved refusal, use `status` to find the **Check now** action and `run notices <intent id>` to retry it.
If a shared read fails, verified history stays available and `chats` reports that history is still arriving,
with the cause.
Run `punchlist chats <chat> --history` to see every verified version and which versions superseded it.
To bring back a version, run `punchlist chats <chat> --restore <version> --replace <version>` with the
two different version handles from history. Only the version named by `--replace` is superseded.
A pending reply cannot be restored. To ask again after a failed reply, use `ask --retry`.
`ask -s`, `ask --stop` and `ask --retry` name the chat by the key `chats` shows, never by its list number, which can
change when chats sync.

If the model runs out of turns without answering, `ask` and `chats` show
“Stopped before an answer: ran out of turns” with any research notes and no sources.

## Writes and approval

Question references in a write take the number shown by `questions` or the permanent ID. If a number matches more
than one question, use the permanent ID.

The CLI sends the arguments or file contents you submit to the host.

`--base <rev>` makes a write notice if a record, including a deal, changed after you read it.

`edit findings` takes only the fields to change. The CLI reads the finding and fills in the rest. Its
`--base <JSON>` takes a snapshot with `title`, `workstream`, `body` and, for edits with numeric citations, the
observed `sources` instead of a revision. The host keeps changes to untouched fields and refuses conflicts.
Use `--body '["A [^1]"]'` for literal text or `--body '[["A",{"cite":1}]]'` for one annotated paragraph.
The flat array `["A",{"cite":1}]` is two body items, not one paragraph, and a standalone citation object is invalid.

`questions <number-or-id>` shows the earlier ready draft under “Earlier draft” when a question is redrafted.
The section includes the full text and its own sources. JSON puts it in `draft.earlier` and keeps the citation
pieces and sources of each draft and the response. Typed responses are plain text. Q&A log exports and workbook
cells omit attached citations and retain literal brackets. An update to a CSV, .xls or .xlsb Q&A log is saved as a new .xlsx
beside it, which stays as it was; `log` then shows the workbook, and the original is no longer read or updated.
While a save waits for another editor who has the log open, the text output of `log` and `log --retry` includes
a line naming that editor; JSON carries the name as `waitingBy` (`log`) or `by` (`log --retry`).

An action that needs approval first describes what would change and returns a receipt. A separate
`--approve <receipt>` call approves it. Deleting a deal also requires typing the deal name exactly. An approval
does not allow overwriting changes made after the preview.

For `import questions`, the receipt previews the counts and first page. The approved result lists every source
row in text and JSON. Each row has a line, a `rowHandle` and an outcome (new, updated, restored, unchanged,
unmatched with a suggestion, waiting, or skipped). Rows with a question include its permanent ID (`questionId`),
number (`n`), final revision (`rev`), and per-row `changes` with labeled before and after values. They also keep
any retained cells and columns, spacing flags, match notes and suggestions. Waiting and skipped rows give a
`reason`, and skipped rows keep the original cells.

A write that can be reversed returns an operation identifier for `undo`. If records have changed, Undo leaves the
action in place. The standard refusal starts with “Not undone,” names the action and up to three affected records,
and counts the rest. It does not say who changed them.

`status` shows pending work. `retry` and `discard` take its operation identifier.
Deal status in JSON lists failed and interrupted retryable operations in `interrupted`, with each operation's
`state` and `error`.

Records and operations are saved before a command reports success. `add deals`, `add questions` and `add findings`
also return the new record's permanent `id`. `add questions` returns its assigned `number`.
To log a question from a chat answer, use `add questions --answer-origin <message-id>` with the question text,
including any edits. Use the reply's `messageId` from `ask` or the answer message's `id` from `chats`.

When `add deals` finds a likely duplicate, its confirmation lists that deal and labelled lines for its counterparty,
structure, sector, technology and creation timestamp beside the new deal's, and how many of the existing data room's
documents the new folders hold by name and size. `impact.twin` in JSON carries every value: `counterparty`,
`newCounterparty`, `createdAt`, `structure`, `newStructure`, `sector`, `newSector`, `technology`, `newTechnology`,
`documentsMatched`, `documentsInExistingRoom` and `documentsInNewFolders`.

### Kept text and notices

Text you have not sent stays on this PC.

- `keep text <target> <text>` saves it.
- `texts` reads every kept text in full and says whether its record changed since.
- `discard texts <target>` removes it and returns what it removed.

`status` reads the app: notices, sign-in, models and the firm's checklist lists. `status --deal <deal>` reads one deal's
status, even when a deal is open. `competingVersions` lists the IDs of the deal's findings and questions that are in
two versions, and `conflicts` shows the versions.
`status --indexing` shows the same document counts. The `indexing.documents` counts come from the document records,
not from the last check. Documents here count as read, unreadable, or undescribed. Documents not here count
separately as `notHere`.
`docs` and `docs <document>` include each listed document's `state`, with whether it is present on this PC and
its read state. Unreadable documents give the reason, and undescribed documents give the number of attempts.
Image-only PDFs that open are read and can be sent whole to the model even if no text was extracted.
A password-protected PDF that cannot be opened is unreadable.
An attachment is present on any PC that can access its shared copy at the time of the check.

If the host opens without reaching the model service, `status` shows the connection as down and includes the
service's message in `connection.modelWhy`. Local commands remain available with a saved sign-in while the host
retries.

`status` lists notices with their numbers and actions.
When an answer is judged against a linked checklist item or issue, the notice gives the verdict (`yes`, `partly` or
`no`) and the model's reason, kept on this PC until closed.

- `dismiss notices <number>` clears a notice, including a kept one.
- `run notices <intent id>` runs the action a notice offers, once.

`status` also lists each firm checklist list with who brought it in, when, and how many versions it has.

A firm holds many checklist lists: one General list, and one list for each structure, sector and technology.
`import items` and `export items` work on one list, chosen by `--layer` and, outside General, `--name`. A deal can
get items from the General list and from one matching list in each other layer, so from up to four lists. `edit deals`
sets the matching names with `--product`, `--sector` and `--technology`.

In a checklist preview, `rewords` shows the full ordered `parts` of a proposed split at the original zero-based
item position. Take a proposed split with `--use-reword <position>`. `--remove` leaves out the whole source row.
Both options use positions from the unexpanded preview. `useReword` lists saved proposals, which are taken again
on re-import when the source row matches.

If a checklist review request throws, the preview reports the first thrown failure. The review waits for the other
requests and records their failures in the failure log.

## Deal memory

`memory` reads every topic in the selected deal. `memory <topic>` reads one topic.

- Text output numbers every line, including non-bullet lines. It does not number the empty line after a final line
  break.
- JSON output keeps the original Markdown.
- Both formats show the deal revision (`rev`).
- `deals <deal>` includes the full memory array.

```sh
punchlist edit memory parties --text "# Deal parties"
punchlist add parties --role Target --name "North-West Holdings"
punchlist memory parties
punchlist edit parties 2 --role Target --name "North-West Holdings" --note "Acquisition target"
punchlist remove parties 2
```

`edit memory` replaces a topic in full.

Party commands write one `- Role: Name` bullet, with an optional ` — note`.

- Only a bullet line can be edited or removed by number.
- A role cannot contain `: `.
- A name cannot contain ` — ` or end in ` —`. Those strings could be read as the start of the name or note.
- Adding or editing a party with the Counterparty or Target role fills the matching deal field, but only if that
  field is the empty string.
- Role matching ignores case, accents and edge spaces. Inner spaces count.

`remove parties` asks for approval first and prints a receipt. Accept it with `--approve <receipt>`. `undo`
restores the party. Each write and its field fill can be undone together.

When you write, pass the revision from your last read as `--base <rev>`. If the deal has changed, the write is
refused. Read the topic again before you retry.

### Look up

`look up` searches the selected deal's documents for its sponsor, parties and deal details.

- Indexing starts it by itself, and the first check follows it (see Auto-run after indexing below). A check run
  while a lookup is still running does not wait for it.
- It appends new parties with verified sources to `parties`. A party is one line, found by its name. A role it finds
  for a listed party joins that line (`Sponsor / Buyer`) with its source.
- It keeps deal information in memory topic files the model names. The model views its memory directory and creates,
  edits, renames or deletes files with the memory tool's commands, in the same conversation as the document read.
  A command that fails comes back to the model as an error result with the provider's exact text. A file whose name
  cannot be one plain file name stays as it is and is named in the lookup's notes.
- Only the topics the run changed are applied, to the deal's current memory in one write; a topic the run did not
  change keeps a person's edit made meanwhile.
- The reasons for citation or format refusals and the notes above are the lookup's notes, shown by
  `status --deal <deal>`. A later lookup without notes clears them.
- If no documents were read, it says so and writes nothing.
- When it changes memory, `undo <undoOpId>` takes back both topic changes together.
- To retry a failure shown in `status --deal <deal>`, run `look up` again.
- `look up` does not recheck the checklist. Run `check` for that.

#### Auto-run after indexing

When indexing ends, the host runs `look up` and then `check new` by itself. The `status --deal <deal>` field
`autoRun` shows where that stands: `quiet`, `lookup`, `check`, `failed` (with the exact error; a host start or a run
that finds documents pays it again), `retrying` (the service is away; each folder-watch round tries again),
`waiting` (`checklist` or `documents`) or `declined`; it is null when nothing is owed.

- `add deals`, `add folders`, `restore`, `index` and `scan docs` take `--auto-run=false` to skip it for that run
  only. A later run that finds documents owes it again. Nothing is shown as checked: a declined run shows
  `declined` until a lookup or a check runs.
- A first index, and `scan docs`, run it at once. Documents the folder watch finds (`timings.folderCheck`) run it
  once a later poll finds nothing more to index.
- When the host starts, every ready deal that is open and not declined runs it, so a run the app was closed in the
  middle of is finished; an owe that waits for a quiet poll still waits. A deal whose run was declined stays off until
  a lookup, a check or a later run that finds documents.
- The lookup runs once per deal (`keyInfoAt`); a failed lookup, or a lookup that read no document from a room that
  has some, keeps the check from running. A deal with no documents or no checklist waits.
- A failed step is tried again at the next round, up to `limits.aiRetries` more times, then rests until the next
  run that finds documents or the host starts again. A service that cannot be reached, a missing sign-in and a check already running do not
  count as tries.
- `check new` runs the first pass by itself: it checks the new and changed documents against the checklist and the
  findings without judging every item again. `check` still checks everything.

`check` checks the whole deal. On success it returns the summary and `standing`, with every row from the deal's
checklist. If no PC has read a folder it could not open, or any items or findings remain unchecked, `check` reports
“Not complete” and exits 1. The failure includes the summary as `summary`, `standing`, `unreadFolders` with folder IDs
and paths, and `unchecked` item and finding counts. The work already recorded stays available. If the rows cannot be
read as well, the failure still reports what was left out and carries the read failure as its cause.
A stopped check returns `standing` when the rows can be read. If the rows cannot be read after a round finishes,
`check` returns the read failure, as it does for chosen items.
`check <item>...` checks only the checklist items named by id (see `items`), again and in full, the way
`check --deep` checks each one: a gap is searched for again, and an item with a finding rechecks that
finding. Nothing else changes: other items, the date of the last check and the offer to check in depth stay as they
were. The check, the draft and chat in a deal also view and edit the deal's memory with the same commands, in their own
conversation. If a run edits deal memory, the result lists the changed topics and `undo <undoOpId>` restores them
together.
The result gives the summary and `standing`, the rows of the chosen items. If any chosen item stays
unchecked, the recheck reports “Not complete” and exits 1 in the same shape, with `standing` limited to the chosen
items. An id the deal does not have is refused
by name, and `--deep` or `--only-left` with items is refused.

The check summary keeps three counts apart. `checklistItems` is every item on the checklist. `itemsInRound` and
`findingsInRound` are what this check went over: an item that already has a finding is checked through that finding,
so it counts under `findingsInRound`, not `itemsInRound`, and a check of only what was left out goes over only those.

## Host lifecycle

`stop host` stops accepting work, waits for pending writes to be saved, then stops the local host. The next command
that needs a host starts one. If the host's start marks cannot be read, the launcher logs why and does not use them
to identify a stalled host.

- `stop host --restart` starts the current build right away. If another caller already started a compatible
  replacement, it uses that one.
- Both forms report a no-op if no host is running or a stop is already in progress.
- If the host ends or stays silent before it confirms the stop, `stop host` says so and names the folder that holds the
  host's log (`host.<id>.log`). A host that fails to start shows what it wrote there.
- A startup discovery error shows the actual folder or LibreOffice discovery failure. The CLI suggests installing
  LibreOffice only when the search completes and finds no copy.
- A host with a different catalog wire version can still be stopped, if it supports the lifecycle request.
- A command that finds a host left running from another build stops it (its pending writes are saved first) and
  starts its own, so no command is served by an older build. A build is named by the hash of its host file and of
  the `host.build` file written beside it.

`team` reports failed folder discovery as an error, not an empty list. The CLI shows the underlying diagnostic when
folder review or the write probe fails. A replacement reports success after old work drains and
the new folder is ready, saved, and active. A refusal keeps the previous selection and reports the underlying
diagnostic, including any failure to restore the previous folder. The host retries a failed restoration.

### Unresolved points

`add unresolved` shows new questions, proposed links with their fingerprints, and any points that still need
`retry unresolved`. One confirmation applies the whole batch. `--preview` shows the same lists without starting an
apply. A finding on a turned-off item is excluded, including when the check row supplies the link.

`retry unresolved` takes the keys in `out` and searches again.

- Retrying before an apply: send the preview's `points` and `links`, so the retry keeps them.
- Retrying after an apply: pass an empty points list and only the failed keys.

### Checklist gap answers and resolution

`items --standing --filter gap` shows each gap's need and the numbers, IDs, and responses of linked questions.
Use the need as `--question` and the response as `--answer` with `check answers` for a verdict and reason.
When an answer fully settles a linked gap, the app marks it resolved and cites the response. The mark appears
under `items --standing --filter person`. When an answer fully settles a linked open finding, the app closes it.
The finding's note shows the question number and the response's text. Existing marks and closures stay in
place. Find an automatic settlement with `history --kind item|finding --record ID` and reverse it with
`undo OPERATION`.

Use `mark items ITEM --status resolved` to record a resolution with one of these sources.

- `--doc-id DOC`, with an optional `--page NUMBER`
- `--question-id QUESTION` for a response on a question in the deal
- `--note TEXT`

`mark items ITEM --status not-resolved --reason TEXT` leaves a gap with the reason. `--status clear` removes the
mark and returns the item to its check and finding standing. Each change returns an operation ID for `undo`.
`mark items` refuses an item that is turned off or has an open finding, and a cited response that is closed.
Standing shows the original citation and reports `source no longer present` when a document or response disappears.

`close settled --preview` shows eligible open questions and what settled their items. Select question IDs with
`close settled QUESTION...` and approve the reviewed receipt with `--approve RECEIPT`. Undo restores the question
statuses and keeps the item marks.

## Sign-in and files

`login` reads a key through hidden input or stdin, never from an argument.

- `login --sso` selects account authorization, for providers that use it.
- For ChatGPT, configured North and Vertex AI accounts, open the link it returns. If loopback cannot reach the host,
  enter the final browser address with `login --callback`. If a registered callback port cannot bind and paste is
  available, the host records the bind error without recording callback values.
- The link and the address work once, within 10 minutes, and only on the host that issued the link. If that host
  stopped, run `login --sso` again.
- Keys and callback URLs never appear in command results. A sign-in refusal or browser launch failure keeps its
  diagnostic with credentials removed.
- `login --logout` signs out and removes a saved ChatGPT account sign-in.

If a command pauses because its credential was refused or expired, it prints one line on stderr.

- Run `punchlist login` in another terminal and the command continues.
- Press Ctrl-C to stop waiting.
- `login --status` reports `waiting` while requests wait for new credentials.
- A damaged saved sign-in is set aside. `punchlist failures` reports its copy and cause.
- If renewal fails, the pending command ends with a signed-out failure.
- A command started while signed out does not wait.

For file intake, the caller reads the path you pass to the CLI. The host consumes a one-use file grant before it
applies the operation.

Commands that produce files take paths explicitly. Source reads can return paths, file URLs, page counts, or native
spreadsheet coordinates and formatting.
