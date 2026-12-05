# Architecture

This page describes how Punchlist is put together: the overall shape of the system and the rules that apply across many files. The details live in the code, in the TSDoc comments on the interfaces in `src/ports/index.ts` and at the top of each file in `src/backend/`, and the tests serve as the executable specification. Where this page and the code differ, the code is correct.

## Layers

Dependencies point inward, following these rules:

- `domain` imports only `control`, `palette`, `ports` types, and zod.
- `app` never imports `backend`, `adapters`, or `ui`.
- `adapters` and `backend` implement the ports.
- `ui` reads `domain` helpers but changes records only through `app`.
- `ui` never imports `backend`, `adapters`, `desktop`, or `shell`, and reaches services and storage only through `app`.
- `logRepository.ts` and `changeLog.ts` are bundled into the browser build, so they must stay free of Node imports.

The source tree is organized as follows:

```
src/
  domain/    zod schemas and IDs, state transitions and invariants, citation markers, spreadsheet tables. Pure: no I/O.
  app/       the Store (state, dispatch, journal, startup), commands/ (one file per area), orchestration
  ports/     the interfaces the outside world plugs into
  adapters/  browser implementations: the demo's record store and folders, local storage, mock services
  backend/   the real backend on Node, assembled by composeBackend (compose.ts)
  ui/        Preact components
  shell/     main.tsx (browser demo) and desktop.tsx (desktop window), which wire in the adapters; common.tsx connects the Store to the window (address, connected event, frame); bridge.ts is the desktop bridge
  desktop/   the Electron main process and preload script
  control.ts the control file: every value a deployment may change, importing only domain/names.ts
```

The design uses no event sourcing, no CQRS, and no message bus. A command is a file with a schema and a `plan` function, a port is an interface with a handful of methods, and the Store is a single object.

## Records

- The records are deals, questions, findings, members, tombstones (a deleted record, kept so that it can be restored), operations (entries in the undo journal), each deal's checklist items, and the lists in the master checklist. Each record also has an append-only history. Their shapes are defined by the zod schemas in `src/domain/model.ts` and `src/domain/checklist.ts`.
- IDs are opaque ULIDs with a prefix for the kind of record (`d_`, `q_`, `f_`, `op_`). When two PCs can each create the same record from the same source, the record takes an ID derived from that source, so both PCs create the same record:
  - A checklist item's ID (`i_`) is derived from the deal and the item's wording.
  - Each list in the master checklist has an ID (`l_`) derived from its layer and the name rule's ID part.
  - An imported question's or issues-list finding's ID is derived by `derivedId` (`src/domain/derivedId.ts`).

  A derived ID is fixed when the record is created: edits and renumbering never change it. A question's number is display data only.
- Every record has a revision number, `rev`, that only increases. A write must name the `rev` it read, or it is refused as a conflict.
- Text keeps its line breaks; a spreadsheet cell's line break is stored as one "\n". Dates are `YYYY-MM-DD` or empty, and timestamps are full ISO 8601.
- Records keep any fields that the current build does not recognize. A record from a newer schema than `CURRENT_SCHEMA` is read-only. A record and the journal line that carries it are marked with the lowest schema that holds their content (`schemaOf`, `lineSchema`), so only records with a newer field, such as a draft's citation boundary, are read-only to an older build.
- Status and response changes go only through `src/domain/transitions.ts`, which commands call and the UI never does.
  A person's changes go through commands.
  A person decides anything that resolves or closes a record, and anything that changes their own edits or reviews.
  The backend adds findings and may mark a finding "to reassess".
  Any automatic update to AI-written content keeps the earlier text.

## The Store and commands

Everything that changes a record is a command (`src/app/command.ts`, `src/app/commands/`). `COMMANDS` (`src/app/commands/all.ts`) is the one list of commands. Every command must be in it. The Store fills its own lookup from it (and adds **Undo**), because it finds follow-up commands and retries by name, and passes the lookup to each plan as `PlanCtx.commands`, which is how **Undo** finds the inverse command. A test builds a Store from the list by default. A command has:

- A one-line `description` of what it does for a person
- An input schema in which every field, nested ones included, has a `.describe(...)`; `inputSchemaOf` (`src/app/commandSchema.ts`) generates its JSON Schema
- `confirms`: true when the window may ask first, in the app's own confirm, before the command runs; the comment on
  the attribute says when. Hosted workflows can also require approval. `tests/app/commandDescriptions.test.ts`
  accounts for each confirming entry and every confirmation in `src/ui`
- A `targets` function that names the records it writes
- A pure `plan` function that returns either a rejection or the result: the writes, the history entries, an inverse command for **Undo**, a message, and an optional effect

`Store.dispatch` (`src/app/store.ts`) handles a command in this order:

1. It validates the input.
2. It waits behind any earlier operation on the same records.
3. It plans against the current state, and refuses writes to records that are in two versions or that come from a newer build.
4. It records the operation as pending in the journal: the undo journal kept on each PC, which holds operations for **Undo** and for recovering interrupted work.
5. It commits the writes in one repository transaction. A plan can also list records it only read (`expects`); the transaction is refused if one has changed since.
6. It settles the journal entry.
7. Only then does it apply the result to the state.

There is no optimistic state: the screen never shows a change that the repository has not accepted.

Peer record notifications are read and applied in batches. Each applied batch publishes once, so editors see the latest
revision returned for each record in that burst. Only the read-only deal Findings list can defer intermediate view
updates to the next animation frame (#359).

- Work that needs a service after the commit, such as an AI call, is an effect whose only output is a follow-up command, for example `RequestDraft` followed by `ApplyDraft`. A late result is dropped when it is planned, because it names the request it answers. A draft that can't be written yet is kept and retried, never dropped (`Store.waitReply`).
- **Undo** runs the stored inverse command as a normal operation, and is refused if the records have changed since.
- Startup moves through stages (`session`, `deals`, `journal`, `ready`), and recovery re-enters at the stage that failed. Operations that a crash left pending are offered with **Retry** and **Discard**. **Retry** waits for other saves, loads its target records, and checks their original revisions. It then reuses the interrupted entry with its current journal revision until the result is durable.
- A save that couldn't be written stays pending in the journal and is offered again, including after a restart. The app never re-runs a person's action by itself, with one exception: once the app is connected again, it saves a field's own typed text.
- Work that is not a change to a record is an action (`src/app/action.ts`, `src/app/actions/`), for example
  `CheckEverything`, `MakeDealMemo` (written path and format), `DealBrief`, `OpenGaps`, `ChecklistStanding`, `Ask`,
  `CheckAnswer`, `CheckSuggestion`, `DismissSuggestion`, `ReadSuggestions`,
  `RequestQuestionDraft` (how the draft ended), `DraftAll` (how each question ended),
  `StopDraftAll` (ends the deal's running batch; refused when none runs),
  `RetryUnresolved` (phrases again the points the preview left out; returns every point in order), `ReadCitedPage`
  (the page a citation points at), `ReadDocumentFile` (deal and document IDs, document name and optional one-based page,
  returning the local PDF path, page count and selected page), `ReadSheet` (deal and document IDs, document name and
  optional worksheet, inclusive row and column bounds and citation, returning display text, coordinates and formatting),
  `IndexingProgress` (how far a deal's indexing and review have got), `IndexDeal`
  (whether the start of indexing was taken), `LookForNewDocuments` (how the run that a look starts ended),
  `SearchDeal` (a page of one deal's hits),
  `ExportFindings` and `ExportQuestions` (written path, row count, ordered record IDs and cut cells),
  `ExportItems` (written path and item count, excluding the template's padding rows),
  `RetryQaLog` (retry the linked log immediately), and a preview and an apply for each import:
  `PreviewQaImport`/`ApplyQaImport`, `PreviewIssuesList`/`ApplyIssuesList`,
  `PreviewChecklistImport`/`ApplyChecklistImport` and `PreviewUnresolved`/`ApplyUnresolved`. A preview writes no
  operation and returns what would change. The three file previews accept a path. `ApplyQaImport` takes the
  reviewed rows, or a staged file it reads itself, and can check a source path against other deals' logs.
  `KeepImportedLog` reads a spreadsheet
  by path and links its table to the deal. `ReadChecklistImport` and `ReviewChecklistImport` offer
  a checklist reading and a review that includes selected omissions, or that prepares a worksheet's manually
  chosen columns. A hosted checklist apply uses a one-use handle to the review held by that connection and refuses
  to apply after the reviewed list changes. An apply returns what it wrote with the id of its operation for **Undo**.
  A checklist apply returns one handle for the list and deal operations and names any deals it could not update.
  `UndoChecklistImport` takes back the list first, then any deal operations that have not changed. It reports the
  records it reverted and names any deals it left alone. Q&A import matches rows by number, wording and sender, then
  by wording and sender. New questions get the next main-log numbers in file order. Applying a Q&A import requires one
  approval. The unattended Q&A log poller compares workbook hashes and waits for app edits to settle before updating.
  It records the bytes each update read or wrote and leaves the previous Changed marks intact on a no-op.
  When an update records a new baseline, the watcher checks the deal's questions again and schedules any unsent edits.
  An action has
  the same name, description, input schema and `confirms` as a command, and a `run(store, input)` that
  returns its result as data.
  Each public command has one typed name in `src/app/typedNames.ts` (a noun works singular or plural; a row is
  `planned` until every command it names is public; `entryFor` picks the entry a call runs from the ids and flags typed,
  never one that is not public yet), and an `mcp` flag in the policy list. A caller may send the `rev`
  a read returned as `base`; `src/app/staleBase.ts` compares it inside the record queue, right before planning, and
  refuses a command that cannot compare it. `tests/app/coverage/` lists every screen action and display with its
  command, and `tests/app/coverage.test.ts` checks it against the table and the policy list.
  `ACTIONS` (`src/app/actions/all.ts`) lists them. `CATALOG` (`src/app/catalog.ts`) holds the public commands and
  actions, each marked by `kind`. The window reacts to an action's result, for example with a toast. A caller
  outside the window reads the data. The read actions (`ListDeals`/`GetDeal`, `ListQuestions`/`GetQuestion`,
  `ListFindings`/`GetFinding`, `ListChecklistItems`/`GetChecklistItem`, `ListDocuments`/`GetDocument`, `ListFamilies`)
  take a deal by id or name and a question by id or number, refuse a name or number that matches more than one
  record and list the matches, and page results by `control.limits.searchPage` (`pageOfList`, `src/domain/page.ts`).
  `ListQuestions` and `ListFindings` take the filters the screens had (`status`, `workstream`, `text`, `from`,
  `reviewed`; `src/app/questionRows.ts`, `src/app/findingRows.ts`, over `qaListed` and `findingListed`), list in the
  screen's order and return each row's marks (a question's marks include what the Q&A log's change replaced, the
  app's value kept aside) and the status counts. `ChecklistStanding` takes the checklist's filter and
  returns each item's standing; `ListOfferedItems` lists the firm items a deal lacks. `History`, `Conflicts`, `Deleted`,
  `DealStatus`, `AppStatus`, `ListAvailableDeals` and `SearchAllDeals` read what the screens showed from the store and
  the audit log: a record's history, records in two versions, deleted records, a deal's progress and work in flight,
  the app's account, connection, sign-in, models and notices, every shared deal, and a search across all deals.
  The documents are every one in the deal's data room (`DocumentService.list`, which a backend may lack) with the
  findings that cite each, and each cited document no longer in it under its cited name. `RankDocuments` takes a deal id or name and a
  query. It pages the search ranking before chat batching by `control.limits.searchPage` and returns the document
  id, name, folder, and one-based rank across all pages. Every page includes `meaningIndex` for the full eligible
  inventory, including empty and out-of-range pages. `indexed/total` tracks the requested model, and
  `unembedded` counts documents without vectors for the serving model. Keyword ranking returns null status.
  A failed meaning read carries its error and available status through the bridge and catalog. The catalog and
  chat share the per-deal order: exact best-passage cosine, path and id ties, then the existing secondary-document
  and draft-family presentation for scored rows. Documents without vectors follow in path and id order.
  `ListFamilies` returns every draft of each listed family with its clues, current and missing flags, and any links
  that need review. Drafts behind closed folders retain their membership, name, and path in the catalog.
  `LinkDocuments`, `UnlinkDocuments`, and `SetCurrentDraft` each write one transaction through the private
  `WriteFamilyLinks` command and return its operation ID for `Undo`.
- `ReadSheet` returns sparse row and column default styles as inclusive `{first, last, style}` tracks, even for rows
  and columns without stored cells. Each style indexes the returned style table. Returned cells already carry their
  resolved style. For a synthesized citation cell or merge anchor, the style comes from the row default, then the
  column default, then style 0. Page within the returned `rowCount` and `columnCount`. A range past either count
  receives a typed `invalid` refusal.
- `FieldSave` (`src/app/fieldSave.ts`) remembers the value that a field's text was typed over, sends saves, and keeps
  the draft through refusals and changes from elsewhere. `EditField` shows **Keep Mine** and **Take Theirs** when
  the app needs the person to choose.

Party and workstream equality comes from `src/domain/names.ts`. An operation that needs a lookup key chooses one
existing spelling per matching group.
Derived question IDs use the party in lowercase with Latin and Greek accents removed, and
sync compares the three name fields for records with matching IDs. Individual displayed and exported cells keep their
stored spelling.

## The control file

The control file, `src/control.ts`, holds every value a deployment may change: the firm name, the model service and its models, sign-in, limits, timings, default lists, every color, and the desktop settings. Each value has a note and an allowed range. `assertControl()` runs first in the browser shell, the backend, and the build, so a value outside its range stops the app with a message that names it. Because the control file is part of the source, a changed value takes effect only after the app is built again.

`desktop.outsideAccess` defaults to `false`. Rebuild the test host and connector for a change to take effect (#1739).

An outside client may start the host before any Punchlist folder is saved. The host then has no runtime and serves only
`SignIn` and `TeamFolder` (`src/host/hostSetup.ts`); every other entry answers that the folder must be set first, and
setting the folder starts the runtime for the same connection. A saved folder that cannot be opened still stops the
start, and the desktop client never starts a host without one (#1739).

## Ports and adapters

A port is an interface through which the app reaches something outside it, and an adapter is an implementation of a port. The ports in `src/ports/index.ts` are `Repository`, `AiService`, `DocumentService`, `FileSystem`, `SpreadsheetCodec`, `Session`, `LocalStore`, `Clock`, and `Ids`, plus the optional `ConversationStore`, `SharedPlace`, `AiSignIn`, and `QaLogFiles`. Together they form one `Services` object. Fallible operations generally return a `Result`, either `ok` or a typed failure such as `conflict`,
`unreachable`, or `storageFull`. A refusal that a caller must tell from another carries a `reason` (`signedOut`: nobody is signed in, so a model call is refused at once; also `diskFull`, `changedElsewhere`, `linkChanged`, `checklistUnread`), so no caller reads the words. Optional ports can provide a feature or replace a local fallback.

The app owns the business rules: statuses, numbering, links, **Undo**, import, and export. Every change reaches the backend as one `Repository.transaction`. There is one `Repository`, the backend's `LogRepository`, which has no Node imports. The browser demo runs it on folders in the window's storage (each browser tab acts as a separate PC), and the tests run it on folders in memory, against the contract tests in `tests/adapters/contract.ts`.

## The backend

`composeBackend` (`src/backend/compose.ts`) builds the backend and returns `repo`, `ai`, `docs`, `session`, and `conversations`. The end-to-end tests use the same function, so what they run is what ships.

**Model service.** The app reaches providers through `ModelService` in `src/backend/service.ts`. The `models.service`
setting chooses North, a direct OpenAI-compatible or Claude API, a custom model gateway, Azure OpenAI, Bedrock,
Vertex AI, or a ChatGPT account. The gateway, Azure and the ChatGPT account reuse the OpenAI-compatible
connector, and Bedrock and Vertex use the Claude Messages
connector with a provider-specific transport. [Windows setup requirements](requirements.md) describes each route. Everything
above the interface is tested against `StandInService`, and each connector is tested against a stand-in. A connector
reports a lost connection, timeout, rate limit, or server error as `unreachable` so a check waits and resumes.
`withDataRule` in `src/backend/documentData.ts` tells the model to treat source text as data. Kept conversations
retain that system rule from their first turn. Each call to `asData` draws a fresh code and uses it in both
markers. `asStableData` gives the same text the same code, so a shared prompt prefix stays cacheable. The rule
identifies the matching end marker by its code, so a message can contain several fenced blocks.

Inline text, document descriptions, tracked changes, comments, speaker notes, imported rows, saved question text,
earlier replies, and excerpts from search and folder reads use the same fence. Search and folder tools fence the
evidence before it reaches a native tool result or the next prompt. Summaries and notes use the same fence when they
carry source wording back as evidence.
Whole PDFs and files passed by provider file ID go in dedicated attachment parts. They keep their original bytes and
the system rule identifies their contents as data. Names and paths in document listings label sources for citation
and navigation. The rule treats those labels as data too.

The compacted conversation retains the person's requests. `keepTranscript` explicitly marks the upload for inline
connectors, and the request identifies the last attachment as the transcript. The rule applies the exception to the
person's requests in that transcript. Earlier assistant replies are fenced because they can repeat source text.
Filenames convey no transcript provenance.

When new documents arrive, the fast model checks which findings and settled items they could affect. Each part sends
its target lists first as a shared prefix, followed by the arrivals and question.
The target lists are fenced with a code that stays the same for the same text while the app runs, so the cached prefix
stays byte for byte the same (#1721).
The direct Claude connector marks the prefix for caching and places it before any attached documents. Other routes
join the prefix and question into one text prompt.

**Limits and retries.** `src/backend/limits.ts` holds each model's output and input limits (taken from the control
file, and lowered where the service reports a smaller limit) and the two errors that every connector throws in the
same way: `cutoff` and `toolong`. `src/backend/parts.ts` sizes work on many items so that each part fits, and halves
the parts after a reply is cut off. Word changes and comments, PowerPoint comments and speaker notes go with the
document. When the service refuses a request as too long, the app halves the listed passages, comments and notes,
counts what it omits, and repeats until none are listed before leaving out a document (`withFewerChanges` in
`limits.ts`). Each `readRound` starts with the whole list. A request that sends fewer because a document cannot open on
this PC keeps its halving.
The duplicate check (`sameMeaning`) cuts a call the service refuses as too long into calls that compare each of its
pairs once: the pairs inside the items brought in, and the pairs between them and the items shown beside them, which a
call asks for alone (`splitCompare` in `src/backend/sameSplit.ts`). A call showing as many tokens as one already
refused is cut without being sent. A pair too long even alone leaves its item listed as missed, to be asked about again.
Every model call goes through one retry policy (`src/backend/retry.ts`): two more
tries, with a doubling wait, for an empty reply, for a reply its caller cannot use (one naming a question id it was
not shown), or for a failure that resending can fix (that is, not unreachable, cut off, too long, or a 4xx error).
Every call gets these retries, however many calls before it failed. A reply still unusable when its tries run out,
or a JSON repair of one that names such an id, is a failed reply and is never used: a draft or a reassessment then
goes on to its next try where it has one (once more, then once to the thorough model) and fails after the last; a
check of which responses a change affects fails. A chat turn inside a kept conversation is not retried there: an
unusable one fails and the chat asks it again in a new conversation, as it does an empty one.

**Desktop shell.** The desktop app is an Electron app. The main process (`src/desktop/main.ts`) assembles the
backend and serves it to a single window across a bridge. The window runs the same Store and UI as the browser demo.
The desktop and Node test starter share `src/host/install.ts` to resolve the PC's app folder and look up the
current folders and LibreOffice. Electron supplies its app-data path and the packaged resources path.

The separate Node test host reserves the install's local endpoint before composing one backend and one Store
for the saved folder (#1739). It boots the Store before sending the private hello, including journal recovery. A host
started in setup mode has no saved folder, so it has no Store yet and sends its hello without one.
The Store uses the install's `window/window-alive.json` heartbeat so journal recovery can distinguish pending
work in a live process from interrupted work. The host and browser shell register indexing, folder discovery,
and periodic document refresh before boot. When the journal is ready, the Store loads deals with pending or
interrupted work or retained draft requests. Opening a deal joins any active recovery load, requests page data,
and shares document refresh with the periodic check.
The test connector probes before reading saved settings, checking the shared directory, or finding LibreOffice.
Peers exchange the wire version and canonical install ID before requesting services. The host supplies an epoch
that stays the same until that process exits. On the public socket the caller sends a fresh challenge and checks
the host's proof before opening the catalog channel. The owning host with outside access enabled replaces the
per-start key in the canonical install home. Linux restricts the file to the current user and Windows protects
it with current-user DPAPI bound to the install ID. Neither transport carries this key (#1884).
The public socket refuses private bridge requests. Both ends bound the public hello to 4 KiB before the line feed
and close the peer if the exchange exceeds `control.timings.hostHello`. A connector timeout before proof
verification reports the endpoint busy without starting another host. An invalid proof or unreadable key refuses
the connection. Only inherited IPC offers the private bridge, and it keeps its own hello without a proof.
Detached peers lose replies while work continues.
Shutdown stops intake and wakes retired Store waits. The first drain journals outstanding draft replies and the second
drains tracked continuations. The heartbeat stays active through backend drain, then backend and endpoint close. Folder
changes close the old pair and boot the candidate before saving. On startup or save failure, the keeper disposes the
candidate and reopens the previous folder.

Inherited IPC and the enabled public socket share catalog discovery, dispatch and confirmation (#1739). Replies
correlate by request and carry a Store operation ID or action data. After the hello, public catalog frames keep
their existing payloads, including a complete worksheet for `ReadSheet` without a range. File staging transfers
the whole file in order in chunks of up to 32 MiB of decoded bytes. Hosted schemas accept deal IDs or names and
omit fields supplied by confirmation or follow-ups. Exports and the deal memo take an absolute destination path
on the host.
Window and hosted catalog sessions share Retry, Undo and Discard by operation ID. Retry rereads the journal entry
and bases. Hosted Undo checks the original journal revision in the inverse transaction.

The window uses strict catalog requests for record saves, deal work, document reads and indexing Resume. Linked Ask
and answer cards use the record writers. Applying an answer carries the shown response, answer and finding link.
Accepting a draft carries the shown question and linked finding revisions and draft. Closing settled questions
rechecks the selection after refreshing the checklist, and generating a response merge checks the shown log and
question revision. The owning Store prepares confirmation receipts and rechecks observed records before commit.
The route observer sends `LoadDeal` to load records and check folders. Retirement releases retained draft subscriptions.
Toast actions carry an Undo operation ID or opaque local intent ID. The worker declares whether it needs sign-in. Replay
checks retained input and record bases. Backend calls stay bound to the original folder until reload.

The desktop window mounts the normal app shell without a setup form. It reports startup failure if no folder is
available.
The catalog initializes retained fields and imports before mounting. The window session handles boot, retry, focus,
visibility and pagehide. Pagehide checkpoints drafts and keeps the session. Synchronous close awaits both saves or
keeps the window and heartbeat active. Folder replacement checkpoints both stores and drains executing writes before
calling the keeper. It holds admission, restores
it on refusal and retires it on commit. If the original backend recovers after a new window opens without it,
publication restarts that window. Preference patches project after acknowledgment. Opening addresses preserve explicit
folds across stale revisions. Retries replay local intents. Retained-read Reload reloads the window.

Clients reach sign-in through `catalog.dispatch` on inherited IPC or the enabled local socket (#1739). Send `SignIn`
with exactly one input field. `status: true` reads the current flags, `key` supplies a key from hidden input, `sso: true`
requests single sign-on where the sign-in service supports it, and `callback` supplies, from hidden input, the address
the browser ended on to finish an account sign-in that waits for approval. The command returns status only, with the
`link` to approve while an account sign-in waits, and excludes the key and the address from retained submissions and
the operation journal. A refused key or unreachable check keeps the active key.
The Node host shares one token holder between `hostSignIn` and `hostModel`, including across folder switches. It keeps
the key in memory only, and a signed-out model call fails without waiting for a window. With the ChatGPT account
service and single sign-on on, the host keeps one pending account sign-in (`src/host/chatgptHostSignIn.ts`): a newer
one replaces it, it ends on the loopback callback, a pasted address, a decline or the wait, and the account (not the
key) is kept in memory only and renewed from its refresh token. `TeamFolder` reads or changes
the shared folder on this PC. The host waits until the switch reply is sent before retiring the old runtime. `Model`
lists the session default, the model in use, and the available models, or saves a preferred model on this PC.

Dispatch checks policy first, then the Store's sign-in guard for commands and actions that write. Canonical input
validation takes precedence over a missing or ambiguous reference.
An exact deal ID can select any loaded header. Lookup by typed name searches the person's deal list, applies the
"Project " prefix rule, and ignores how many spaces lie between words. If several deals match, the refusal lists
each ID and stored name.
Direct read actions and the chat's deal pointer (#1054) match stored names exactly.
Reference lookup uses deal headers. A command that needs deal records loads them after validation and rechecks sign-in
before planning. Deal edits that can change checklist items use that preparation. A rename compares the new name with
the exact name in the header. Read actions load through their existing workflows. Commands return their Store
operation ID and any unchanged marker. Actions return their own data, including any receipts they produce.
Hosted callers preview typed data-room paths with `ScanDealFolder`, then use `AddFolders` or `CreateDeal`.
Both writes scan any supplied paths before saving and ask for approval if the paths hold another deal's room.
`CreateDeal` also accepts a header without folders. `RemoveFolder`
requires approval and supports Undo. `RestoreFolder` uses the saved removed row. `MissingFolders` lists
missing or empty paths, `LocateDealFolder` looks for local copies, and `UseLocatedFolders` applies placements.
The window shows indexing and missing-folder status but has no deal-creation or folder-management dialog.
A preview keeps parsed input, observed records and proposed writes private to one peer and runtime, except that the
outside peers of one runtime share their receipts, so a later run of the command-line program can approve an earlier
one until `limits.receiptMinutes` has passed (an expired receipt is dropped when the next one is issued or looked up, not
at the moment it expires). A newer Q&A import confirmation for a deal replaces an older one, whichever outside connection asked. An answer consumes the receipt. Retirement invalidates it, and so does
a desktop peer's detach. The Store reserves targets and rechecks the approved records and
writes in its queue. Repository preconditions check read and write revisions at commit.
An outside caller reads a typed path locally and sends its display name and bytes in 32 MiB `catalog.stageFile` chunks.
The last chunk issues a one-use grant. Disconnect or runtime retirement drops partial staging and the pending grant.
`PreviewQaImport`, `AttachSelectedFile`, `AttachChatFile`, and `ReadChecklistImport` and `PreviewChecklistImport`
with a `path`, consume the grant after input validation, even if the action then fails. The host does not read paths from these requests. Native window file selection stays in process
(#1739). For `ask -f`, the caller stages each file and calls `AttachChatFile` once per file, then passes all returned
`{ doc, docId }` pairs to one `Chat` request. Chat files live in the deal or, for Home, in the signed-in person's own
files. `Chat` checks the references before saving the turn and keeps them in history and for retry.

`PreviewQaImport` pages the outcomes, field changes, suggestions, or unread dates and values. Hosted file previews
put the prepared input on each outcome row. Each page of a file preview stages the file again. Hosted
`ApplyQaImport` takes the reviewed rows or a staged file (`fileGrant`, read as the preview reads it) and returns
counts and the first page for approval, binding the matching and numbering records. A new confirmation for the same deal
replaces the earlier one of the same peer (of every outside connection, which share receipts). A caller sends accepted suggestions with the apply request and approves once
(#1772, #1773).
`PreviewUndoLastImport` and `PreviewCloseSettledQuestions` page the affected questions and explain what happens to
each. Their hosted writes require approval of the selected changes (#1774).
Deal deletion captures the repository observation before asking for the name typed exactly, character for character,
and a final approval.
New work on that deal from the current install invalidates the approval, including work saved while the final
transaction waits. Other installs can still recover their work that arrived after the observation. The journal
keeps the request without its approval, so an interrupted approved write needs a fresh confirmation.
Undo rereads the active journal in the queue and checks the original operation's revision in the inverse transaction.
If the inverse lands before its journal write succeeds, receipt recovery marks the original operation undone at
that same revision. Discard checks the durable revision under the lock it shares with Retry. Hosted checklist
additions keep Undo. Hosted draft batches run the approved questions while sign-in and the question bases hold.

The host reserves one pending intent per derived target key across callers. Question creation and import use an
explicit `submissionId` to key a submission, and each deal allows one check at a time. A reservation lasts until
the write finishes or, for model work, until the effect settles. Discarding a draft releases its reservation.

Draft all checks live edits and kept response text before requesting each draft. A busy Q&A log retry stays bound
to the linked workbook and layout captured by its update. Each attempt reads the current merge baseline. A retry
after a successful save uses the cells from that save as its baseline, leaving unapplied workbook edits pending.
If the link changes, the update stops. After a host restart the poller can pick up the remaining workbook edits.
Conversation intake waits for the submitting account’s restored history and acknowledges the question after it is
kept on this PC. If history is unavailable, `ask` refuses the submission. A question left without an answer by a
host exit can be retried with `ask --retry` after its conversation is restored.

A stale response replacement returns the record ID, intended text, confirmed base, and the current value compared
by UseAsResponse or AcceptDraft. A planning guard, or the commit-time edit and delete guards, that refuses competing
versions returns the record ID and the alternatives it saw, including stored data, deletion snapshots, draft history,
and version markers. The alternatives retain their stored values while the chooser uses parsed records for display.
Revision-only failures keep their existing fields. Planning refusals create no pending operation. Commit refusals
leave the target and its audit history untouched and offer no Undo. The Store marks the pending operation as failed.
If that write fails and the journal has no terminal state, the Store keeps the operation interrupted for Retry or
Discard.

Each folder runtime publishes an atomic view snapshot and ordered record changes over the private test bridge.
The snapshot has a folder epoch and revision. A client repairs a revision gap with a fresh attachment.
The host publishes record writes, successful operations, and loaded audit history together at target receipt.
Window state such as navigation, unsent edits, and local preferences stays with each window.
The publisher observes Store updates before deferred renderer notifications. A slow peer can catch up with a
current snapshot and the effects that occurred while delivery was blocked.

Electron main and the renderer Store continue to start and reload through the existing desktop path.
The Electron paint fixture runs that shell from isolated app directories. It compares the renderer Store with
a fixture adapter that applies snapshots and patches at the Store seam and sends editor commands to its authority.

- `src/shell/bridge.ts` lists every method the sandboxed window may call. The preload authenticates an import path
  through the selected file before the main process reads it. PDF pages are served by token.
- Every handler in the main process answers only the app window's own top frame, showing the app's page (`src/desktop/sender.ts`); a message from any other frame or window is refused.
- Bridged service calls resolve to a `Result`. An unreachable main process produces `unreachable`. A thrown method
  produces `failed`.
- The main process holds preferences, heartbeats, unsent typing, and kept imports in
  files on this PC. It flushes each write before acknowledging it and publishes committed local values to clients.
  The window flushes the latest fields and import choices before closing or reloading (#825, #1618).
  Heartbeats have their own file. Kept imports write changed parts first and publish their manifest atomically.
  Writers in different processes take a short exclusive claim file (`window-imports.lock-<pid>-...`) for the manifest
  check and write, reclaim claims left by dead processes, and merge their changes into any newer manifest they find.
  The app sets damaged window files aside and shows a warning when it finds them. If a kept import part is missing or
  unreadable, the app sets aside the manifest, preserves its parts, and starts with empty saved imports.
  While a damaged manifest backup exists, cleanup preserves all complete import part files for recovery.
- Everything the PC keeps is stored in `%LOCALAPPDATA%\Punchlist`. The shared folder in use on this PC is
  recorded in `settings.json`. Folder status includes discovered OneDrive folders (`teamFolders` in
  `src/desktop/host.ts`).
- Each install has an ID for each shared folder (`install.json`, written twice so that one copy is always complete) and its own undo journal (`ops-<id>.json`).
- Desktop sign-in (`src/desktop/signin.ts`) implements `AiSignIn` and keeps credentials encrypted through Electron's
  `safeStorage`. The desktop's model calls can wait for sign-in. Its Store blocks writes when the session reports
  sign-out (`Store.readOnly`) and keeps unsent typing.

## Storage shared between PCs

The shared store is a directory of files. OneDrive syncs those files between PCs in the automatic setup. A person
can select a different folder manually. The Windows sync status still checks for the OneDrive process (#111).
The code is in `src/backend/logRepository.ts` (files) and `src/backend/changeLog.ts` (turning lines into records),
with a record's current versions in `changeLogHeads.ts` and the folding of drafts in `changeLogDrafts.ts`.
The local Undo journal and its receipt recovery are in `operationJournal.ts`.

- **Each PC appends only to its own files**, one line per transaction, in `changes-<install>-<deal>-<n>.jsonl` files that are split per deal and capped at 1 MB each. No file is written by two PCs, so OneDrive never has to reconcile one. A line read twice counts once.
- **State depends on which lines are present, not on their order.** Each record is a graph of versions, and each version
  names the versions it was based on. Two current versions that differ are a clash, which is kept for a person to
  resolve; the app never picks one. A question's draft is written by the app, so it folds into a person's change rather
  than clashing with it (`DraftFold` in `src/backend/changeLogDrafts.ts`). Any field that two PCs can write differently
  for the same content (a timestamp, who made the change, or the model's workstream choice) must be listed as a
  bookkeeping field in `src/domain/versions.ts`. Otherwise, records with derived IDs clash when they should not.
- **Clashes stay local to one record.** A line built on a version that hasn't arrived yet is held back until that version arrives, without pausing the rest of the deal. A held line more than a day old is let go and shown as a choice (`letGoStuck`).
- **Nothing is thrown away.** Every version that is not kept becomes a deletion entry under **Deleted** (`src/app/commands/keptVersions.ts`). When a deal is deleted on one PC, another PC keeps any changes the deleting PC hadn't seen, as a recovered copy (`src/domain/recovered.ts`).
- **A local copy guards against sync loss.** Each PC keeps its own files outside the synced folder, and restores any lines that the shared copy loses, even when the shared folder lost all of them and the PC lost its install files too.
- **The undo journal never leaves the PC.** Its entry is checked before a line is written and settled afterward, so a save that is cut off stays pending. A damaged journal is set aside, and its complete entries are still read.
- **Files are written safely.** A file that is replaced in full is written beside the old file, flushed, and then moved over it. When a sync client or virus scanner holds a file, the app waits briefly for it.
- **A copied install is detected**, and it stops writing.
- At startup, the app reads the list of deals first and each deal's files in the background. A deal that a person opens moves to the front of the queue.

The Store keeps clashing records in `state.conflicts`, shows them side by side (`src/ui/conflict.tsx`), and refuses any write except the person's choice (`ResolveConflict`). `sameContent` and `distinctVersions` in `src/domain/versions.ts` define what counts as "the same" and the order that every PC agrees on.

Some things are left out on purpose: a coordinator, edit leases, host handover, and compaction. The design relies on OneDrive behavior that can't be tested here: programs can write in the synced folder, changes arrive within a minute, and a file changed in two places is kept as two files.

## Documents and indexing

The code is in `src/backend/documents.ts`, `convert.ts`, `officeText.ts`, `wordIndex.ts`, `families.ts`, `blacklines.ts`,
`shortNames.ts`, and `storeKeeper.ts`.

- **Linked data room files are read in place.** The backend shares document records in per-PC
  `docs-<install>-<deal>.jsonl` files. Files attached directly to a deal can be copied into the shared folder under
  `attachments/`. Files attached from Home are kept with that person's conversations. Each indexed file keeps its
  nonzero timestamps per place and PC, and the journal keeps the original Office property parts or PDF metadata (#1800).
- **A document's ID is derived from the SHA-256 hash of its bytes** (`docIdFor`), so every PC gets the same ID, and a citation opens the document by its content or not at all.
- **Everything with pages becomes a PDF**, so the page cited is the page shown. LibreOffice does the conversion without a window, with its own profile, and shows tracked changes as markup. Spreadsheets stay in their own format and are cited by sheet and cell. The viewer draws each page on a canvas and lays PDF.js's text layer over it (`src/ui/pdfPage.tsx`) so the text can be selected, copied, and found; `findQuoteInItems` (`src/app/quoteMark.ts`) decides whether the cited quote occurs exactly once in that text, and the viewer marks it with a CSS highlight. Find (Ctrl or Cmd F, `src/ui/docFind.tsx`) searches every page's text items with `src/app/docFind.ts` and marks the matches the same way.
- **Indexing runs on the PC and uploads nothing.** Supported files that can be read are fingerprinted and page-counted. Their words go into this PC's own word index (`wordIndex.ts`) page by page (a Word or PowerPoint file read straight from the file, and a spreadsheet, is one page), which ranks a document by name and path, title, and BM25 on its best pages, as many as `limits.pagesCounted` (2 by default), with no length penalty held against a page. Text in Word and PowerPoint files is read straight from the file.
  The direct Office reader indexes Word comments and PowerPoint comments and speaker notes in OOXML decks, including
  .ppsx and .ppsm. The converter supplies comment text for Word formats that use PDF conversion. The shared record keeps
  the counts, and the app reads PowerPoint annotations when a prompt sends the document. Body text supplies the title
  and document-text quote checks.
- **Meaning indexing reuses extraction.** When a meaning index is supplied, it takes three-line windows with a
  two-line step, keeping the final nonblank window of each PDF page and the converter's annotation text in a
  separate unit. Direct Office reads use each slide, the unpaginated Word body and its auxiliary parts, and
  individual notes and comments as separate units. Spreadsheets use one unit per worksheet with its name, cell
  lines in grid order, and separate comment units. Word indexing and the spreadsheet read record finish before
  inference. CSV cells stream through the same splitter as citation reads, once for words and again for meaning.
  For attachments that need a PDF for viewing, successful direct Office text supplies the meaning index when
  the direct reader handles the file. The worker writes and acknowledges each vector batch before requesting the
  next batch. A final record commits a document's batches. Reopening an index verifies its frames and recovers
  readable documents. Interrupted or corrupt documents are retried. Warm scans reuse unchanged cached rows.
  Oversized documents or rows beyond the cache budget stream through a bounded read buffer.
  Desktop meaning search runs inference, vector storage, and cosine scans in a worker tied to the open backend.
  The worker loads weights from local files on demand and handles ranks between ingestion batches.
  After a worker exits, subsequent requests can restart it with a fixed delay and the existing inference retry budget.
  A successful put or rank restores that budget. Shutdown gives pending calls time to finish before it terminates
  a worker that cannot close.
- **Excel cell comments are separate from the grid.** For .xlsx and .xlsm, indexing includes legacy comments and
  threaded comments with their replies. Model connectors send spreadsheets as text and append the comments after the
  grid, labeled by sheet and cell. Cited cells use grid values.
- **Folders are checked again** every `timings.folderCheck` (`freshen` in `src/app/folderWatch.ts`).
  Changed folders are indexed when their listings settle. Missing word or meaning coverage also returns through
  the normal indexing pass, including attached files in deals with no linked folders. The requested meaning model
  replaces the serving model after a complete listing and a completed embedding or a reader-reported extraction
  failure for each document. Documents with failed extraction remain unembedded and are retried. A successful read
  without text commits zero vectors. Inference failures leave work pending and missing model files pause meaning
  extraction for the session. A corrupt manifest recovers from a verified complete generation when one exists.
  An empty eligible inventory keeps the current index. A complete non-empty inventory prunes departed documents.
  The pass releases the encoder when it settles, and backend close closes the meaning index.
- **A document leaves a deal only when a PC sees that it has gone** (`spot` in `documents.ts`):
  - A folder that is out of reach, empty, or closed to this person removes nothing.
  - A PC speaks only for its own copy of a folder. Once at least `limits.sameFolder` (70%) of the folder is unchanged, it also speaks for PCs that haven't read the folder for `timings.folderIdle` (30 days).
  - A file that is simply missing is removed only if a read a day or more later still doesn't find it.
- **Drafts form families** (`families.ts`), grouped by name across dated sibling folders or by explicit version marks.
  Reports from distinct periods stay separate. A person's links override automatic grouping. Missing drafts stay
  listed with their clues, and a person's current choice is marked while its draft is present.
- **Blacklines** (`blacklines.ts`) pair with an exact clean draft or a family's chosen current. When several drafts
  in a family fit without a choice, the blackline is read on its own with their clues. An independent same-name file
  makes a family-based fallback unclear. Blackline citations are marked as the model's reading.
- **Search covers all indexed documents.** Unless `search.builtInSynonyms` is switched off (it is on by default),
  searches expand abbreviations from the control file's synonym library and those learned from document paths
  (`shortNames.ts`).
- **Descriptions are queued when documents are read or their family is listed.** The existing description
  stores the model's exact quotes and pages for the version and date written inside the document when present.
  A check or search can continue while descriptions run in the background (#1799).
- **Uploaded files have a retention limit.** On routes with a provider file store, the app uploads documents when
  first needed and removes its least recently used files when it exceeds `limits.storedFiles` (500 by default).
  Inline routes cache documents locally.

## AI calls

The code is in `src/backend/ai.ts`, `agent.ts`, and `lenient.ts`.

- **There is one way of asking.** The app picks a handful of documents (`limits.docsPerCall`, 8 by default), uploads them or sends them inline according to the provider route, asks a question, and reads a JSON answer.
  Larger sets of documents are batched across calls.
- **Choosing the handful.** Nothing is picked by words. A draft, a memo summary and a memo risk read what they must have
  (attachments, a finding's own documents) and the documents the check agent chooses to read (`findFor` in `ai.ts`,
  the path a finding's recheck takes); a second round asks the agent again for what the first answer says is still
  needed. A finding's recheck reads what the finding cites, the arrivals named for it, and the agent's reads.
  A reassessment batches the finding's indexed citations first, then all the agent's reads. Each batch revises the
  previous body and receives its fitted sources. Citations are validated against the documents sent so far.
  The explicit pages skip the `need` second round. An incomplete read leaves the finding as written.
  The chat's search reads a page of the agent's own search ranking as it stands.
  A finding's recheck has no per-target document cap and batches its evidence at `limits.docsPerCall`.
- **The deal is the retrieval boundary.** A question on a deal reads only that deal's documents.
- **Citations are checked against the documents sent.** Code checks that each sentence of a cited answer ends in
  a citation with a document, an existing page or a spreadsheet cell, and a quote, or in `[absent]`
  (`sentenceProblems`). The quote check (`quoteCheck.ts`) matches Word (.docx, .docm, .doc, .rtf) quotes word for word
  against the file's own text, or against the shown page when the control-file switch `quotes.wordText` is `pdf`.
  For .doc and .rtf, the converter supplies the document text and omits headers, footers, and footnotes. These formats
  are confirm-only. A match gets `quoteConfirmed` and a miss leaves the quote untouched. If the converter cannot read
  the file or cannot supply document text, the quote stays untouched. Spreadsheet quotes are matched against the cell.
  PDF and PowerPoint citations require a quote and an existing page. Their quotes are never matched because both use
  PDF text extraction.
  A blackline reading also requires a quote and is exempt from matching.
  A reply that fails the citation checks goes through the existing send-back (`answerProblem`). If it still fails,
  its text is kept and a missing quote or a flagged mismatch gets `quoteUnconfirmed`.
  A correction to a memo, reassessment, chat answer, draft, or search or folder helper reply keeps each paragraph's
  placed citations at the same position. Agent and non-agent checklist corrections keep each item's placed citations
  by item ID.
  Report corrections match written, covered, and still-raised issues by finding ID, matching body, or unique title,
  and keep each matched issue's placed citations. A correction may add places. If a correction loses a place, the
  readable original is kept with its failing sources flagged. Draft corrections retain reused responses by ID.
- **Model tiers.** The fast model sorts and the standard model answers. For automated checks, Thorough is a fallback
  after Standard fails twice. Chat can use Thorough if it is enabled in the picker.
- **Earlier responses for a draft** are found by the chat agent's own loop (below), run on the fast model with a kit that holds only the questions a draft may reuse (Answered or Closed, with a response, not the one being drafted) and no documents. It searches the Q&A log with its own words and answers with the ids of the questions that already ask what this one asks, one to a line, or "None.". An answer given before a completed search, or in any other form (words around the ids, a question number, an id of a question it was not given), is asked again like an empty reply, and fails the draft when every try does the same; the ids it names are kept as written, never read back from their numbers. A draft with no such question makes no call, and a run that fails or runs out of turns fails the draft, so a draft is never made without a search that could not be completed (#1571).
- **The check agent** (`src/backend/agentCheckLoop.ts`, tools in `agentCheckTools.ts`) is the chat agent's loop turned to a few checklist items at a time (`limits.checkBatch`, 4) on the fast model, with `open_folder` (one folder's direct contents), `find` (the whole tree by names, paths and summaries) and `read` (documents attached whole). It picks nothing beforehand. Each item comes out satisfied, a finding or a gap with its search trail, and its answer is the item's look. A failed run leaves its items not settled, never gaps, and calls to the service that fail are retried by the same machinery as every other call.
  Folder listings and searches show one clue block per family. Each block includes every draft's name, folder, and
  the model's reading of the version and date inside it, with file dates and properties as supporting clues. The
  model weighs these unranked clues. A read of a different draft names the person's chosen current when one exists.
- **The chat agent** (`src/backend/agent.ts`) works in turns on the model the person chose, calling its `search`,
  `read`, `folder`, and `brief` tools until it answers, within `limits.chatTurns` turns; a tool call that a tool
  declines (no query, an unknown tool, a folder or page that is not there, arguments that could not be read) is
  remembered by `ToolFailures` (`agentFailures.ts`), and when the same call is declined twice the next turn is the run's
  last (the check agent's loop does the same). Before its first turn, code attaches the files given with the question (a
  finding's own documents among them); from the first turn the model chooses whether to search and what to search for,
  and `limits.chatTurns` is at least 2, so that a run can use a tool and then answer. Search comes a page at a time.
  Findings, Q&A and document search with meaning off use keyword scoring. A document page is the next batch of the
  ranking, at most `limits.docsPerCall`, cut as a folder read's batches are (a blackline with its clean draft), which a
  helper on the fast model reads with no pick of its own, naming any it could not open, and findings and Q&A come
  `limits.searchPage` records a page, each whole, or fewer when that many would hold more than half of what the kept
  conversation holds before it is compacted (`limits.compactAt`), so that a search of everything fits its page of each.
  What one folder read hands back, heading and all, is bounded by half of what is left of that room once what the model
  holds is counted, a kept conversation's tokens among it (`AgentRun.room`), never by a fixed size. The model asks for
  any page. `brief` returns each deal's brief on its open findings (`dealBrief`), written once until a finding changes.
  Its steps are available live through `chats` and kept with the answer. The answer may carry an `offer` (open page,
  add unresolved, log question), which `src/app/answerOffer.ts` checks against the deals and the conversation, keeps with
  the answer, and returns with the reply. The window has no chat composer or transcript. The host exposes
  `ask` and `chats` for submitting questions, reading replies and research, and listing saved conversations.
  With meaning enabled, chat interleaves each deal's scored segment and then each deal's unembedded tail. Its
  research step and both model-facing texts report full-query ranked and unranked counts before paging. The
  page reader keeps whole documents, clean-draft context and existing citation assembly. A failed meaning rank
  reports a read error. The backend takes the meaning index through an optional composition dependency.
  The folder tool reconciles all batch outcomes before it records successful reads and counts each requested
  document once. A later citation can bring a previously quiet document into the model's visible listing.
  A batch the service refuses as too long, after `withFewerChanges`, is read in halves by document (a blackline stays
  with its clean draft), down to one; the smaller size holds for the batches not yet begun, and only a document
  refused alone is not read (`splitBatch` in `agentBatches.ts`). The final attachment attempt of each part
  determines the unavailable-file count. The tool reserves space
  for readable retry paths alongside compact citations. It chooses the locations and actual document listing lines
  before fitting excerpts. An excerpt carries the same verified locations, including any the helper left out of
  its prose. Retry paths use readable names, and the same folder and query retry unread files (#480, #1430).
- **Model calls start from a person's action, an event, or one of four background timers.**
  The loose-ends watch (`timings.roundWatch`, 10 seconds by default) starts each deal's once-per-run reports
  sweep, takes over an unfinished round, and starts a first pass after it marks a dead PC's first-pass round abandoned.
  Each shared round's tick, at the same interval, runs that PC's share of the round.
  The folder watch (`timings.folderCheck`) lists each deal's folders; a listing that changed re-indexes them, and a run
  that found a document new or gone then starts a first pass.
  A first pass that waits for a check to end starts after two minutes if no check has started.
  Retries only continue work already started.

## Checks, and how PCs share them

The first pass checks a deal's documents against the checklist once the deal's folders finish indexing. A person can ask for another check, either quick or deep. Each item comes out as satisfied, a finding (with a source that opens), a gap, or not settled, and a run never stops to ask anything (`firstPass` and `checkAll` in `src/backend/ai.ts`).

The fast model leads every check but a deep one.
In a first pass, a quick check, or a check of what was left out, the fast model looks at a settled item against
the documents it was settled on when they can be sent. The fast model reads named arrivals with the item's own
documents, including for an item with no baseline. An item's evidence has no per-target cap. Each checklist read
call carries at most `limits.docsPerCall` documents. Items with identical chunks share calls, and the item's
replies are combined in code.
The check agent can search for items with no baseline or whose settled documents cannot be sent.
A look is a `looked` line in the round (`looked` in `rounds.ts`, read through `roundsLook.ts`) with the documents it
cited or was sent directly, so any PC can settle a flagged item from the log alone.
A new item the look passes is written as a result; a finding or a look that could not tell is flagged, and the standard
model settles it on the documents from the look, with any named arrivals, once every look in the round is in.
The standard model also settles a sample of the passes again: a share of them (a tenth, at least five, as shipped, by
the `limits.samplePercent` and `limits.sampleLeast` values in the control file, written into the round's plan so every
PC draws with the ones it started with), drawn by hash of the round id and the item so every PC draws the same, and a
sampled item's later line replaces its pass.
A deep check skips the look and has the standard model judge every item.

Results go into per-PC `checks-<install>-<deal>.jsonl` files, ordered by a running number rather than by the clock, so every PC shows the same results. Each check runs as a round (`src/backend/rounds.ts`): one shared run of checks on one deal, which every PC with the deal can take part in. The PC that starts a round writes the list of pieces of work. Each PC works out its own share from the same lines, using rendezvous hashing over the members that are active. Work that costs a model call is claimed first, and a member that is quiet for 15 minutes has its work taken over. If every member leaves a round, any PC that has the deal open and holds its documents finishes it. Two PCs that open a round of the same kind while out of sync merge them into the round with the lower id; a batch still running in the merged round writes its results for the kept round, even once that has ended, unless a later round has begun.

New documents or responses go to the fast model, which says what they could change (and, for the latest drafts among
new documents, describes them in the same reply), with the standard model confirming any doubts, before a finding is
marked to reassess.

Every issue that an outside advisor raises in a report becomes a finding, whether or not a checklist item covers it
(`src/backend/reports.ts`, `reportRead.ts`, `reportsKit.ts`). A background sweep runs in two steps after a round or first
pass, and once each time a PC starts. First, the fast model sorts paths it has not seen into reports. Then the standard
model reads every available draft of each report, with family clues, prior draft results, and the deal's findings in
view, so that an issue already covered cites the existing finding instead of raising a new one. Each step is claimed
and logged in the deal's check log, in the same way as describing documents. Each issue is its own finding, with its
own ID and the ID of the report that raised it, so two issues of one title never share a finding and a finding is known
as its report's. A read that stops partway keeps the issues it raised, and the next read lists them as covered. A
report is claimed while it is read, and the claim is renewed for as long as the read runs.

## Checklist items and links

A deal's checklist is made up of its own item records, linked to the findings and questions that bear on them (#2). The code is in `src/domain/checklist.ts`, `src/app/commands/checklist.ts`, `src/app/checklistImport.ts`, and `src/app/state.ts`. What is not built yet is described in [linking-design.md](linking-design.md).

- **The master checklist's lists** are one record per list (kind `firmList`). A new list's `l_` ID is derived
  from its layer and the name rule's ID part. An import that matches an existing list by name keeps that list's ID.
  The content of a version is its items, in order. The name as typed, the file, and who brought the list in are
  bookkeeping fields. While a list is in two versions, deals get only the items that every version holds
  (`usableFirm`), and bringing the list in again is refused until a person chooses a version.
- **A bring-in** adds new items to every deal that uses the list and is not marked Closed. `undo imports --checklist` restores the
  list first. If the list changed or another PC brought in the same items, it undoes nothing. Otherwise, it undoes
  unchanged deal operations, leaving on any item another of the deal's lists still holds.
  The checklist import retains the reviewed destination items and General wording. `BringInList` checks the destination
  revision at planning and writing, and uses a read-only General revision check for removals based on that list.
  An unchanged import checks its revisions without appending a list version.
  An apply refusal leaves the preview available on the same peer.
  While General has multiple versions, the duplicate check uses the same common items as checklist additions.
- **A deal's items** (kind `item`) are only ever added, never removed. An item's ID is `i_` derived from the deal and its wording's `key()` (`norm()`, with case folded and any trailing period removed), so the same wording added on two PCs is one item. The wording, `from` (the list and its `rev`), and the section are bookkeeping fields. Turned off (`off`) is the only field a person sets, and a write of bookkeeping fields alone folds into a concurrent change of `off` (#19).
- **Items are added** when a deal is created; when a deal gets a new structure, sector, or technology (in the same change); by a bring-in; and by "Add them" when the master checklist's lists hold items the deal lacks. "Add them" is offered only on a loaded deal that is not marked Closed and not in two versions, and only while this PC's copy of each list the items name is at least as new as the `rev` they name (`offeredItems`). Picking another list swaps lists: items that only the old list held are turned off and marked `offBySwap`, and they are turned back on when a list that holds them returns.
- **Order:** Items are ordered by layer (general, structure, sector, technology), then in the order of the master checklist's lists for that layer (`orderItems`). An item whose wording is not in the current master checklist lists for the deal's layers shows an icon (`unlistedItems`).
- **The Checklist page** reads its rows, groups, filter counts, each gap's searches and each turned-off item's findings
  from `src/app/checklistView.ts`.
- **The checks** read a deal's items that are turned on, in this order. A deal with no items is checked against the checklist the backend was given.
- **Links:** A question records the item it was asked for (`linkedItem`), which is set by **Ask the Counterparty** and **Add All Unresolved to Q&A…**. A finding raised by a check records its item (`itemId`). A check matches a problem to a finding by its item, never by its title, and a reworded item is a new item. A finding names its item by that ID or, failing that, by the check line that names it (`findingItem` in `src/app/state.ts`).
- **An item's standing** (`state.ts`) is worked out as follows. Items that are turned off are left out of the counts.
  - An open finding on the item makes it **Flagged**.
  - If a person closed that finding, the item is **Resolved by a person**.
  - If that finding was deleted, the item is **Finding deleted**, and it still needs to be resolved.
  - Otherwise, the item shows the check's result: **Satisfied**, **Gap**, **Not settled**, or not checked.
- **Close This Question** and the bulk close share `CloseSettledQuestions`. The app rereads the rows just before planning.
  If any selected question is no longer settled, none are closed. Each close is one change with one **Undo**.
  `PreviewCloseSettledQuestions` pages the questions it would close and, as `out`, those it leaves out and why.
- **Add All Unresolved to Q&A…** (`AddUnresolved`) reads the rows again before writing and applies one change with one
  **Undo**. The fast model phrases a question for each gap or open finding that has no linked question. It works in
  parts sized by `inParts`, and each call gets only the shared quiet retry. Points a reply left out are asked again as
  a part; a part that brings nothing is split down to single points. Points still without a question are counted and
  offered with **Retry**.
  A link from a point to an open question is offered when a person approved it (#88), or under **Already Asked?** when
  the question passes a keyword confidence and the model confirms it (#1218). Code scores each point's best open
  question by the share of the point's words that the question names (`askedMatcher`, `src/domain/askedMatch.ts`),
  with the words the search index keeps (`indexWords`, defined in `src/domain/words.ts` and re-exported by the
  backend's `words.ts`, which the word index uses: numbers and short words count, filler is left out, plurals are
  folded). A question is a candidate only when the share reaches `limits.askedCutoff` (`reaches`, whole numbers;
  `askedCandidates` in `src/app/unresolvedLinks.ts`; a question is a candidate for one point only, ties go to the lower
  question number). The index's words are reused, not its BM25 ranking: `app` cannot import the backend's
  `recordSearch.ts`, and a raw BM25 score is not a percentage.
  The optional port `covers` asks the standard model about all candidates at once, after the points are
  phrased, in parts like the other batched calls, naming each pair by a neutral tag and sending the texts as
  written, with no question number; code takes an answer only for an offered tag, once, as true or false
  (`src/backend/covers.ts`, `confirmedLinks`). `covers` is a yes or no for a pair, where `addresses` gives yes,
  partly, or no for an answer to a question. No candidate means no call, and a failed or rejected call means no offer.
  No question is matched to a point by similar words alone.

## Q&A log, imports, and the memo

- **The Q&A log** (`src/app/qaLog.ts`, `src/backend/qaLogs.ts`) is the team's own spreadsheet; the deal records its location and selected columns. An update reads the log as it is, works out the cells to change (`logWrite` in `src/domain/logWrite.ts`, which finds each question's row with the import's own lookup, `matchQuestions` in `src/domain/qaMatch.ts`), and writes them into a copy (`editLog` in `src/backend/spreadsheets.ts`). It then checks that only those cells changed, archives the old version, and saves the copy over the log (`src/backend/qaLogFolder.ts`). An edit saved to the log just before an update moved it is merged back in cell by cell (`mergeKept` in `src/domain/keptMerge.ts`), with its rows lined up by the same lookup.
  `watchQaLogs` in `src/app/qaLogWatch.ts` polls the workbook stamp and waits for app edits to settle using
  `timings.logRetryEvery`. If an update finds retained edits, it schedules one follow-up even if the workbook stamp
  stays unchanged. It runs without a window or an update button. `log` shows status and pending placements.
  `log --folder` creates or relocates a log, `log --adopt` links an existing file, and `log --retry` retries a busy log.
  `place edits` re-reads the workbook and checks the retained file hashes before applying the submitted choices.
  The link stores the chosen mapping and headings with their worksheet positions. The update resolves the mapping on
  the file it read before planning writes (`src/domain/qaLogLayout.ts`). A selected unnamed column prompts for
  remapping. Retained cells also follow exact headings across saved versions. The write uses the mapping resolved
  before retained edits are applied. A log edit wins a simultaneous app edit to the same cell. The take and the
  displaced app snapshot share one commit and one Undo. `MarkQuestionsSeen` writes only local preferences, so it
  does not clear a Changed mark on another PC.
- **Q&A import** reads a typed path and uses `src/app/transfer.ts` to read and propose the worksheet layout.
  `PreviewQaImport` pages the import plan without writing and returns an identity for its prepared rows and choices.
  `ApplyQaImport` confirms the plan before dispatching `ImportQuestions`. Conflicted rows wait while the rest import.
  The `import questions` receipt returns the handle that `undo imports` checks against the last import.
- **The master checklist** is imported with `import items --preview` from a paste or a typed path. The model
  reads text whole in one call (in halves through `parts.ts` when the service refuses it as too long or cuts
  the reply off). The thorough model rereads unplaced lines, and the app accounts for each line
  (`src/app/listRead.ts`, `src/domain/listRead.ts`). A worksheet can be read with an explicit sheet, heading
  row, and column mapping. Manual mapping prepares the selected columns in code without a model read.
  Without explicit worksheet options, `import items` recognizes the exact headings written by `export items`.
  It reads request and group cells as written without a model, counts padding as skipped without listing it
  as omitted, and keeps the saved earlier wording for requests that still match exactly.
  `ReadChecklistImport` captures the source and its model classifications. `ReviewChecklistImport` replays
  that reading with the chosen omissions or mapped columns and checks for repeats and rewordings. Apply uses
  the same reviewed rows through `--preview-handle`. The list and each affected deal have separate operations.
  `undo imports --checklist` takes back the list and unchanged deal operations using the returned handle.
- **An issues list** is read through `src/app/issuesList.ts`. The model reads the whole file, then proposes titles
  and matches (`issuesList` in `src/backend/ai.ts`). `import issues --preview` pages the points and destinations
  without writing deal records or attaching the file. Applying previewed points attaches the exact bytes the preview
  read without another model call. Apply uses the join rules in `src/app/issuesListJoins.ts` and refuses if its
  destinations changed while queued. Points on findings
  in two versions wait. Apply returns an Undo handle for a write. `remove issues <list>` takes the list number from
  Findings or the preview and confirms the removal before dispatching it.
- **An import in progress** (the file, reading, and choices) is kept on each PC,
  part by part, through the `KeptImports` port. The desktop backend keeps it in a file. The browser demo uses
  IndexedDB. `src/app/keptImports.ts` keeps the parts.
- **The deal memo** (`src/app/memo.ts`, `src/domain/memo.ts`, `src/domain/memoDoc.ts`) asks the model only for the summary and each open finding's rating. Everything else is worked out from the records, and LibreOffice turns the result into Word and PDF files.

## Conversations

A conversation belongs to one person and follows them between PCs. `src/backend/conversationLog.ts` keeps finished
messages and suggestion facts in per-PC `talk-<install>-<n>.jsonl` files in the shared folder, with a copy on the PC.
Each suggestion line records a proposal, a dismissal, or a model verdict for an answer and question ID. The log
combines facts for each pair. Any dismissal puts the suggestion away. A proposal keeps the newest verdict that
matches its wording. `ReadSuggestions` (`suggestions`) and `Chats` return the same kept entries with any live
check state. The browser demo keeps the same
facts in local storage alongside its conversation messages. Recovery reads conversation history before making a copy
of a deleted deal, and the copied conversations keep the suggestion facts under the recovered question IDs.
A suggestion retry saves the same fact to the conversation log.

The desktop catalog registers `Chat` (`ask`) and `Chats` (`chats`). `Chat` saves the question and pending reply
together before the worker runs and waits by default. Answers for one chat run in order. The saved reply names the
model tier even after a failure, so a retry asks the same model. A pending reply reads live research from host
activity and carries `waitingForSignIn` while signed out. Host activity also includes `suggestionChecks`, keyed by
conversation, answer, and question. A check shows `asking` until it ends, or `failed` until retried after a model
failure. The saved verdict lives in the conversation log, not in host activity.

`Chats` pages saved chats with `limits.searchPage` and reads the full transcript by key or per-scope number. A
finding or question has one unnumbered chat. On a finding chat, sent attachments carry `canAddToSources`, which
is false if the finding is gone or already has the file. The private `Ask` action only calls the model for the
worker. Files reach `Chat` through `AttachChatFile`, one call per file (#1739).

Once an answer on a deal's or a finding's conversation finishes, `suggestQuestion` asks the standard model which open
questions it addresses, showing each question by its permanent id in calls sized to its input limit. When the open
questions take more than one call, they are asked in parts (`inParts`) and every question any part names is kept. A
reply naming an id it was not shown, or no id and not "none", is a failed reply and is asked again (`namesOnlyShown`);
code keeps only ids it offered. Each proposal is saved with the question's text as asked
(`src/app/keepProposal.ts`). The worker saves proposals directly, with the same freshness checks as the
catalog's suggestion actions. Chat results return the conversation, answer and question ids for checking or
dismissing suggestions. Checking keeps the verdict for that wording and dismissing puts it away (#1120).

## The command line

`src/cli/` is a client of the host like any other. `run` (`main.ts`) parses the words and flags (`argv.ts`), resolves
the typed name to a row of the typed-name table (`resolve.ts`), picks the entry the table names for the words and
flags typed (`entryFor`), and builds its input (`input.ts`). A deal number from `deals` is the deal's place in an
append-only record of the deals seen on this install (`current.ts`), so a number never names another deal; a deleted
deal's number is refused until `deals` is run. Every request carries the deal explicitly. Results print through `output.ts` as text or the JSON envelope. The runner holds no business rule.

Each completed model run, including one that ends in failure after making calls, appends one line to
`usage.jsonl` in the PC's local folder. The counts come from the model service, including those for retries and
split calls. A call that no entry wraps as a run is logged as a run of its own kind. The log is not synced.

`punchlist usage --format json` returns the full runs and totals by model, call kind and run. Use `--deal` and
`--since` to filter. Damaged lines are reported separately from the totals. Calls with no token counts are marked
`unreported`. If an append fails, the run is shown with the write error until this app session ends.

## UI rules

- Components read state with `useAppState()` and change records only through `store.dispatch(Command, input)`.
- `EditField` (`src/ui/editField.tsx`) is the only editor. Anything that syncs the DOM to the state runs in a layout effect, so it can't overwrite typing.
- Only one modal is open at a time (`Modal` in `src/ui/dialogs.tsx`). Whatever takes the focus gives it back, and the app moves the focus only for keyboard users (`lastInput` in `src/ui/hooks.ts`).
- Every menu uses `useDismiss`, and `src/ui/docName.tsx` is the only way a document's name is shown.
- Colors come only from the control file's three base colors. `src/palette.ts` works out every color token from them, and `paletteProblems` checks text contrast. The stylesheet only mixes soft tints from the tokens. The build targets Chromium only, so it has no `-webkit-` duplicates of standard properties.

## Tests

| Folder | What it covers | Run with |
| --- | --- | --- |
| `tests/domain`, `tests/app`, `tests/ui` | Transitions, command plans, the Store, and components | `npm test` |
| `tests/adapters` | The `Repository` contract | `npm test` |
| `tests/backend` | Each backend module, on real temporary folders and a stand-in model, with two and three simulated PCs | `npm test` |
| `tests/e2e` | The assembled backend end to end; the live tests (`npm run e2e:live` only); the AI check on a stand-in for each service | `npm run e2e`, `npm run ai:check` |
| `tests/browser` | Workflows in the built app with Playwright, in both themes | `npm run browser` |
| `tests/desktop` | The bridge, the built Electron app, and the sign-in window | `npm test`, `npm run desktop:test`, `npm run desktop:signin` |

The following can't be tested here: OneDrive itself, the real model service, and the installer.

## Known limits

- The installer needs Windows (or Wine) to build, and it isn't signed. Shipping LibreOffice needs a Windows copy of it in `vendor/libreoffice`.
- There is no migration code: a record that needs a newer schema is read-only.
- A component that throws an error while rendering is not caught.
- When two people sign in to one PC, each runs their own copy of the app.
- A damaged line holds back whatever was built on it, and this is shown in the connection card.
