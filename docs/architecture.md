# Architecture

This page describes how Punchlist is put together: the overall shape of the system and the rules that apply across many files. The details live in the code, in the TSDoc comments on the interfaces in `src/ports/index.ts` and at the top of each file in `src/backend/`, and the tests serve as the executable specification. Where this page and the code differ, the code is correct.

## Layers

```text
src/cli/       routes typed commands, stages input files, prompts and formats results
src/host/      own-install socket, process ownership, sign-in, file grants and one active folder runtime
src/app/       the Store, public catalog, action and command plans, selectors and workflows
src/domain/    record schemas, IDs, transitions, matching, citations and spreadsheet tables without I/O
src/ports/     service and storage interfaces
src/backend/   Node implementations of storage, indexing, conversion and model services
src/adapters/  clock, IDs and CSV codec
src/control.ts configurable values and their validation
```

The CLI submits requests to the host. The host composes the backend and one Store for the connected team folder.
The Store applies commands and actions through ports. Domain code and command plans do not touch storage or services
outside those interfaces. The design uses no event sourcing, CQRS, or message bus.

## Records

- The records are deals, questions, findings, members, tombstones (a deleted record, kept so that it can be restored), operations (entries in the undo journal), each deal's checklist items, and the lists in the master checklist. Each record also has an append-only history. Their shapes are defined by the zod schemas in `src/domain/model.ts` and `src/domain/checklist.ts`.
- IDs are opaque ULIDs with a prefix for the kind of record (`d_`, `q_`, `f_`, `op_`). When two PCs can each create the same record from the same source, the record takes an ID derived from that source, so both PCs create the same record:
  - A checklist item's ID (`i_`) is derived from the deal and the item's wording.
  - Each list in the master checklist has an ID (`l_`) derived from its layer and the name rule's ID part.
  - An imported question's or issues-list finding's ID is derived by `derivedId` (`src/domain/derivedId.ts`).

  A derived ID is fixed when the record is created: edits and renumbering never change it. A question's number is display data only.
- Deal memory is stored on the deal as an array of topics, each with a name and Markdown text. A deal with no
  memory has no topics. Edits to the memory and deal header share the deal's version history, conflict resolution,
  and Undo. The backend reads the parties topic from that record for check and draft prompts.
  `LookUpKeyInformation` uses the check agent to select documents for a standard-model read. It appends parties
  only when their citations are verified and appends deal details without replacing existing text. The private
  apply command checks the deal's current memory and puts both topics and any header fills in one Undo.
  Party scoping (`src/backend/partyScope.ts`): the check's stages are told the target and the scope rule, each cited
  place carries the party its document is about, and `check()` turns an "ok" resting only on another party's documents
  (or a finding raised only from them) into a gap that names them. The fast look and the check agent name the
  documents an "ok" rests on with the party of each, so the same check runs on their answers.
- Every record has a revision number, `rev`, that only increases. A write must name the `rev` it read, or it is refused as a conflict.
- Text keeps its line breaks; a spreadsheet cell's line break is stored as one "\n". Dates are `YYYY-MM-DD` or empty, and timestamps are full ISO 8601.
- Records keep fields the current build does not recognize. Records newer than `CURRENT_SCHEMA` are read-only.
  A record and its journal line are marked with the lowest schema that holds their content (`schemaOf`, `lineSchema`).
  An older build can still change unrelated records. Retired schema numbers are reserved.
- Finding detail, drafts, and responses store literal strings and text with attached citation pieces. Model and
  chat writers bind markers to their fitted source list. Quoted responses contribute only literal plain text.
  JSON reads preserve pieces and sources. Search, prompts, workbook cells and exports project plain words.
  Memos use finding sources for footnotes. Stored pieces require schema 6, including in audit and Undo snapshots.
  The current schema is 7. Only records with an earlier ready draft need schema 7, including deletion and Undo
  snapshots. The earlier draft keeps its own text, sources, and wording hash.
  History never interprets earlier citations against the current record's sources.
- The Store leaves unreadable records unchanged and omits them from its view. It records all schema issues for
  each quarantined record and shows an aggregate warning.
- Status and response changes go only through `src/domain/transitions.ts`, which commands call.
  A person's changes go through commands.
  The app closes a gap or a finding itself when an answer settles it, shows what settled it, and offers Undo.
  A person decides changes to their own edits or reviews.
  The backend adds findings and may mark a finding "to reassess".
  Any automatic update to AI-written content keeps the earlier text.

## The Store and commands

Everything that changes a record is a command (`src/app/command.ts`, `src/app/commands/`). `COMMANDS`
(`src/app/commands/all.ts`) is the one list of commands. Every command must be in it. The Store fills its own lookup
from it (and adds `undo`), because it finds follow-up commands and retries by name, and passes the lookup to each plan
as `PlanCtx.commands`, which is how `undo` finds the inverse command. A test builds a Store from the list by default.
A command has:

- A one-line `description` of what it does for a person
- An input schema in which every field, nested ones included, has a `.describe(...)`; `inputSchemaOf` (`src/app/commandSchema.ts`) generates its JSON Schema
- `confirms` says whether the hosted command needs approval before it can write, with the conditions in the entry's
  documentation. A confirmation can name affected records and include an impact report.
- A `targets` function that names the records it writes
- A pure `plan` function that returns either a rejection or the result: the writes, the history entries, an inverse
  command for `undo`, a message, and an optional effect

`Store.dispatch` (`src/app/store.ts`) handles a command in this order:

1. It validates the input.
2. It waits behind any earlier operation on the same records.
3. It plans against the current state, and refuses writes to records that are in two versions or that come from a newer build.
4. It records the operation as pending in the journal: the undo journal kept on each PC, which holds operations for
   `undo` and for recovering interrupted work.
5. It commits the writes in one repository transaction. A plan can also list records it only read (`expects`); the transaction is refused if one has changed since.
6. It settles the journal entry.
7. Only then does it apply the result to the state.

There is no optimistic state. The Store only applies a change once the repository accepts it. Peer notifications
are read and applied in batches, with one state publication per batch.

- Work that needs a service after the commit, such as an AI call, is an effect. It may return a follow-up
  command, for example `RequestDraft` followed by `ApplyDraft`, or finish successfully without one. An effect
  failure is recorded without undoing the parent write. An effect ended by Stop is not a failure. A late
  result is dropped when it is planned, because it names the request it answers. A draft that can't be
  written yet is kept and retried, never dropped (`Store.waitReply`).
- `undo` runs the stored inverse command as a normal operation, and is refused if the records have changed since.
- Startup moves through stages (`session`, `deals`, `journal`, `ready`), and recovery re-enters at the stage that
  failed. Operations that a crash left pending are offered with `retry` and `discard`. `retry` waits for other
  saves, loads its target records, and checks their original revisions.
  It validates the recorded input against the command schema without rewriting it and reuses the interrupted entry
  with its current journal revision until the result is durable.
- A save that couldn't be written stays pending in the journal and is offered again, including after a restart. The
  app never re-runs a person's submitted operation by itself.
- Work that is not a change to a record is an action (`src/app/action.ts`, `src/app/actions/`), for example
  `CheckEverything`, `MakeDealMemo` (the Word and PDF paths written),
  `DealBrief`, `OpenGaps`, `ChecklistStanding`, `Ask`,
  `CheckAnswer`, `CheckSuggestion`, `DismissSuggestion`, `ReadSuggestions`,
  `RequestQuestionDraft` (how the draft ended), `DraftAll` (how each question ended),
  `StopDraftAll` (returns which deal's batch was stopped, or refuses when none runs),
  `RetryUnresolved` (searches again for the points the preview left out, then phrases only the unmatched ones),
  `ReadCitedPage`
  (the page a citation points at), `ReadDocumentFile` (deal and document IDs, document name and optional one-based page,
  returning the local PDF path, page count and selected page), `ReadSheet` (deal and document IDs, document name and
  optional worksheet, inclusive row and column bounds and citation, returning display text, coordinates and formatting).
  Worksheet names match in any case, with spaces and accents as written. Citing a missing worksheet returns an invalid
  result, not the first worksheet. Other document commands include
  `IndexingProgress` (how far a deal's indexing and review have got), `IndexDeal`
  (whether the start of indexing was taken), `LookForNewDocuments` (how the run that a look starts ended),
  `SearchDeal` (a page of one deal's hits),
  `ExportQuestions` (written path, row count, ordered record IDs and cut cells),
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
  to apply after the reviewed list changes. An apply returns what it wrote with a handle for undoing it.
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
  Each public command has one typed name in `src/app/typedNames.ts` (a noun works singular or plural;
  `entryFor` picks the entry a call runs from the ids and flags typed, never one that is not public yet), and an
  `mcp` flag in the policy list. A caller may send the `rev`
  a read returned as `base`; `src/app/staleBase.ts` compares it inside the record queue, right before planning, and
  refuses a command that cannot compare it. `EditDeal` compares it when its preview observes the deal, so a deal edit whose deal this host has seen change is refused before a receipt is issued, and the receipt's own guard refuses a write over a change that arrives later. `tests/app/coverage/` lists public workflow coverage.
  `ACTIONS` (`src/app/actions/all.ts`) lists actions. `src/app/catalog.ts` collects commands and actions into
  the public catalog, each marked by `kind`. The read actions (`ListDeals`/`GetDeal`, `ListQuestions`/`GetQuestion`,
  `ListFindings`/`GetFinding`, `ReadMemory`, `ListChecklistItems`/`GetChecklistItem`, `ListDocuments`/`GetDocument`, `ListFamilies`)
  take a deal ID after the catalog resolves any name. They take a question by ID or number, list the matches
  when a number is ambiguous, and page results by `control.limits.searchPage` (`pageOfList`, `src/domain/page.ts`).
  `ListQuestions` and `ListFindings` take the filters (`status`, `workstream`, `text`, `from`,
  `reviewed`; `src/app/questionRows.ts`, `src/app/findingRows.ts`, over `qaListed` and `findingListed`), list in the
  catalog order and return each row's marks (a question's marks include what the Q&A log's change replaced, the
  app's value kept aside) and the status counts. `ChecklistStanding` takes the checklist's filter and
  returns each item's standing, mark, and linked responses on gaps. `ListOfferedItems` lists the firm items a deal
  lacks. `History`, `Conflicts`, `Deleted`,
  `DealStatus`, `AppStatus`, `ListAvailableDeals` and `SearchAllDeals` read the Store and
  the audit log: a record's history, records in two versions, deleted records, a deal's progress and work in flight,
  the app's account, connection, sign-in, models and notices, every shared deal, and a search across all deals.
  The documents are every one in the deal's data room (`DocumentService.list`, which a backend may lack) with the
  findings that cite each, and each cited document no longer in it under its cited name.
  `RankDocuments` takes a deal reference and a query. It pages the search ranking before chat batching by
  `control.limits.searchPage` and returns the document ID, name, folder, and one-based rank across all pages.
  Every page includes `meaningIndex` for the full eligible inventory, including empty and out-of-range pages.
  `indexed/total` tracks the requested model, and `unembedded` counts documents without vectors for the serving model.
  Keyword ranking returns null status.
  A missing model falls back to keyword ranking and records the error in the failure log. Other meaning failures
  carry their error and available status through the catalog. The catalog and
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
Party and workstream equality comes from `src/domain/names.ts`. An operation that needs a lookup key chooses one
existing spelling per matching group.
Derived question IDs use the same comparison key as name matching.
Sync compares the three name fields for records with matching IDs. Individual displayed and exported cells keep their
stored spelling.

## The control file

`src/control.ts` holds the firm name, model settings, sign-in methods, limits, shared folder name, and defaults. The
host and backend validate these settings at startup. Rebuild the program to apply a change. The shipped CLI build
enables its local catalog endpoint. An outside connection has no access to raw ports.

The host can start before a Punchlist folder is saved. It has no runtime in that state, and `SignIn` and `TeamFolder`
are the only operations it can dispatch. Setup can use an empty folder or create a missing folder through the folder
keeper. Setting the folder boots the runtime for the same connection. Replacing a saved folder requires a target with
Punchlist records. The host saves and reloads the folder path exactly as given (#2312).
An unavailable saved folder still refuses startup.

## Ports and adapters

A port is an interface through which the app reaches something outside it, and an adapter is an implementation of a port. The ports in `src/ports/index.ts` are `Repository`, `AiService`, `DocumentService`, `FileSystem`, `SpreadsheetCodec`, `Session`, `LocalStore`, `Clock`, and `Ids`, plus the optional `ConversationStore`, `SharedPlace`, `AiSignIn`, and `QaLogFiles`. Together they form one `Services` object. Fallible operations generally return a `Result`, either `ok` or a typed failure such as `conflict`,
`unreachable`, or `storageFull`. A refusal that a caller must tell from another carries a `reason` (`signedOut`: nobody is signed in, so a model call is refused at once; also `diskFull`, `changedElsewhere`, `linkChanged`, `checklistUnread`), so no caller reads the words. Optional ports can provide a feature or replace a local fallback.

The app owns statuses, numbering, links, Undo, imports and exports. A change reaches `LogRepository` as one
`Repository.transaction`. The tests run the same repository on memory or temporary disk folders, including its
contract tests in `tests/adapters/contract.ts`.

## The backend

`composeBackend` (`src/backend/compose.ts`) builds the backend and returns `repo`, `ai`, `docs`, `session`, and `conversations`. The end-to-end tests use the same function, so what they run is what ships.

**Model service.** The app reaches providers through `ModelService` in `src/backend/service.ts`. The `models.service`
setting chooses North, a direct OpenAI-compatible or Claude API, a custom model gateway, Azure OpenAI, Bedrock,
Vertex AI, or a ChatGPT account. The gateway, Azure and the ChatGPT account reuse the OpenAI-compatible
connector, and Bedrock and Vertex use the Claude Messages
connector with a provider-specific transport. The direct Claude connector streams its replies through the SDK's
stream helper, as Anthropic's spec advises (`src/backend/claudeStream.ts` reads what the helper raises); Bedrock and
Vertex answer whole. The SDK does not retry a failure after the stream began, so the connector asks again, up to
`limits.aiRetries`, for a busy `error` event, a lost body or a stream that ends early, and then reports it
`unreachable` with the provider's text. The app's retry policy (`src/backend/retry.ts`) leaves `unreachable` alone,
and does not replay a kept conversation turn, so the connector's retry is what covers those turns. A failure before
the reply starts is retried by the SDK. These are two budgets, as Codex CLI keeps `request_max_retries` and
`stream_max_retries` apart (`codex-rs/model-provider-info/src/lib.rs`). [Setup requirements](requirements.md) describes each route. Everything
above the interface is tested against `StandInService`, and each connector is tested against a stand-in. A connector
reports a lost connection, timeout, rate limit, or server error as `unreachable` so a check waits and resumes.
`withDataRule` in `src/backend/documentData.ts` tells the model to treat source text as data. Kept conversations
retain that system rule from their first turn. Each call to `asData` draws a fresh code and uses it in both
markers. `asStableData` gives the same text the same code, so a shared prompt prefix stays cacheable. The rule
identifies the matching end marker by its code, so a message can contain several fenced blocks. A saved record the
model must name goes through `asRecord` instead: its begin and end lines carry the record's own permanent id as the
code, so the id is shown once and a reply cannot name a second, random code (#1162).

**Structured replies.** A call that needs a reply in a fixed JSON format names its schema (`schema` on the call,
`src/backend/replySchemas.ts`), and the connector sends it in its provider's own field; the prompt still names the
shape. Direct Claude sends `output_config.format` to a model whose model list says `structured_outputs` is
supported; Bedrock sends it to the Claude models whose Bedrock model card lists structured outputs on InvokeModel
(`src/backend/bedrockStructuredOutput.ts`); OpenAI's own API sends the Responses API's `text.format`
(chat completions' `response_format`) to the models
its published rule names (GPT-4o 2024-08-06 and later, GPT-4.1, GPT-5 and later, and the o-series);
Azure OpenAI and the ChatGPT account send it for every model;
North sends `response_format` (and
`strict_tools` with tools). Vertex AI, OpenAI-compatible servers and gateways, and a direct model the list does not
name keep the prompt-and-repair path. Only the suggested question, the affected-items lists and the memo and brief
paragraphs name a schema so far; the other JSON replies still rely on the prompt and repair. OpenAI's strict mode needs every field required, so a schema marks an optional field nullable
(`src/backend/replySchema.ts`).

Inline text, document descriptions, tracked changes, comments, speaker notes, imported rows, saved question text,
earlier replies, and excerpts from search and folder reads use the same fence. Search and folder tools fence the
evidence before it reaches a native tool result or the next prompt. Summaries and notes use the same fence when they
carry source wording back as evidence.
Whole PDFs and files passed by provider file ID go in dedicated attachment parts. They keep their original bytes and
the system rule identifies their contents as data. Names and paths in document listings label sources for citation
and navigation. The rule treats those labels as data too.

A service with `compaction: 'server'` is sent the chat's earlier messages as separate messages (`earlier`) and
compacts a long chat itself: the Claude API, Bedrock and Claude on Google Cloud through `context_management`
(`claudeCompaction.ts`; Bedrock takes the beta in the body, Google Cloud in the `anthropic-beta` header), and the
Responses API through `compact_threshold` (`responsesCompaction.ts`). The edit rides on every request
(on the Claude API only for a model the model list says takes it)
from the first turn, with the app's threshold for the model as its trigger (at most the input limit, and for
Claude at least `LOWEST_TRIGGER`, the API's 50,000-token floor).
The app keeps such a conversation until the input limit, so the service gets the request that makes it compact.
A reply holding a compaction block replaces the messages before it in the next request, as the API documents; a
block with no summary is ignored and those messages stay.
Other services are sent the text in the prompt, shortened first when the chat does not fit
`limits.compactAt` with the question and instructions, as Codex compacts (`codex-rs/core/src/compact.rs`): the fast
model summarizes the whole chat, the earlier summary among it, and what is sent is the person's own most recent
messages as written, up to `limits.chatKeepTokens` (four UTF-8 bytes a token; the message that does not fit is cut in the middle
to what is left), followed by the summary (`chatSummary.ts`,
`KeptConversation.planEarlier`). A server route is shortened the same way when the chat passes
`limits.compactShare` of the input limit, or when the request would not otherwise fit the input. The summary is
saved on the answer as a checkpoint (`summary`: text and the id of the question it was made for), as Open WebUI
keeps its own, and the next question applies it. A summary request the service refuses as too long is asked again
without its oldest message. A request that is still too large after that is refused.
A Claude request holds at most 1,999 earlier messages, the Bedrock request limit less the new question.
Earlier assistant replies are fenced because they can repeat source text. The search tool's `chat` target is always
offered and searches the whole saved chat.

When new documents arrive, the fast model checks which findings and settled items they could affect. Each part sends
its target lists first as a shared prefix, followed by the arrivals and question.
The target lists show each finding and item under its own id, which is the same on every call, so the cached prefix
stays byte for byte the same (#1721).
The direct Claude connector marks the prefix for caching and places it before any attached documents. Other routes
join the prefix and question into one text prompt. Check and response draft calls use the same shared prefix path
for the fenced parties topic when it has text (#1739).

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
Every model call goes through the outer quiet retry policy (`src/backend/retry.ts`). It asks twice more by default
for empty or unusable replies and for failures that resending can fix. Exceptions that trigger a retry are recorded
quietly in the failure log. An exception that ends the call is passed to the caller. A successful HTTP reply that
is not JSON follows this path, with its exact body kept. The connectors classify provider response codes before
length wording and report failures as `ModelError`. Fetch-based connectors share the inner retry loop
(`src/backend/requestRetry.ts`). It also records failed attempts quietly in the failure log before retrying,
and redacts credentials before reporting the terminal error. It caps Retry-After (seconds or HTTP date) at 60 seconds
and applies jitter only to its own backoff. The direct SDK route keeps the SDK's inner loop. A spend or
usage cap skips inner retries and uses the outage schedule, showing the provider's own message while the service
is unavailable.
A non-text member makes a text list unusable before the caller uses it (#1105).
Every call gets these retries, however many calls before it failed. A reply still unusable when its tries run out,
or a JSON repair of one that names such an id, is a failed reply and is never used: a draft or a reassessment then
goes on to its next try where it has one (once more, then once to the thorough model) and fails after the last; a
check of which responses a change affects fails. An unusable or empty turn fails and the chat asks it again in a new
conversation. The connector still retries busy HTTP responses in the kept conversation. If North still returns a
500 for a native tool result after those retries, the chat sends the result as a user message in the same conversation.
A 403 fails the turn without changing the tool mode.

### Process, setup and transport

The CLI starts `host.mjs` only if it cannot connect to its install's local endpoint. The host reserves ownership
before composing the backend and booting the Store. Inherited process IPC reports startup success or failure.
Commands then use the local catalog endpoint, with a user-scoped named pipe on Windows or a private Unix socket
on Linux. The handshake checks the protocol version and canonical install ID. Each host process has its own epoch.

The caller sends a fresh challenge and checks the host's proof before opening the catalog channel. The owning host
with outside access enabled replaces the per-start key in the canonical install home. Linux restricts the file to
the current user and Windows protects it with current-user DPAPI bound to the install ID. The key is never sent
over either transport (#1884).

Both ends bound the public hello to 4 KiB before the line feed and close the peer if the exchange exceeds
`control.timings.hostHello`. The deadline bounds the peer's silence only. A connector timeout reports the endpoint
busy without starting another host. The connector then reads the local key outside that deadline, bounded by its
own 15 seconds; an invalid proof or an unreadable or stuck key refuses the connection. Later public requests allow
48 MiB per frame before the line feed. File staging sends the whole file in decoded chunks of up to 32 MiB, and
replies keep their existing payloads, including the full worksheet for `ReadSheet` without a range (#1884).

The socket lifecycle method `host.stop` uses a lifecycle hello: the host checks the install identity and proof but
not the catalog version, so it can stop a host with a different catalog version that still supports that method.
A lifecycle connection may send only `host.stop`. The method works in setup mode and runs outside folder admission.
It acknowledges first, then drains work and completes after releasing the endpoint. A second stop during the drain
is a no-op.

The host owns its own life (`src/host/processLifecycle.ts`). `stop host`, SIGTERM, SIGINT, SIGHUP (and SIGBREAK on
Windows), a launcher `shutdown` message and a fatal error (`uncaughtException`, `unhandledRejection`) all go through one
shutdown: model work stops, replies in flight finish, the runtime closes, and the endpoint is released. The host then logs `stopped` and exits: 0 after a stop or
signal, 1 after a fatal error, a second signal or a drain that outlasts `timings.modelWait` plus
`timings.hostStopGrace`, which the host logs with the step it was waiting on. A signal during start waits until the
host owns its endpoint.

Each launch gives the host its own log file, `host.<id>.log` in the local folder, as its stdout and stderr
(`src/host/hostLog.ts`). The host's first line records its pid and it writes its events and errors there as JSON
lines. The launcher quotes the file in a start failure, and before each launch deletes the files of hosts that are
gone, oldest first past `debug.hostLogBytes`; a file whose host is alive is never deleted. The launcher waits
`timings.hostStart` plus `timings.hostHello` for the first message, then sends SIGTERM and, after the stop wait,
SIGKILL. A host that owns its endpoint writes its own `host.starting.<pid>.json` (with its pid's start time) and removes it when ready, so
the next launcher that finds the endpoint silent can end a host whose start never finished, only while that pid still
has the recorded start time; a ready host that is slow to
answer is still reported busy. `stop` waits at most the drain bound plus `timings.hostHello` and then says the host
ended without confirming, naming the log folder.

`src/host/install.ts` resolves local paths, the saved shared folder, and LibreOffice. LibreOffice is found by
`findSoffice` in `src/backend/soffice.ts`, the one search the host launch uses, and the converter is given the path it
finds: the bundled copy, then the installed locations, then PATH. A failed startup discovery retains its diagnostic.
Only a completed search that finds no LibreOffice suggests installing it. `team` uses the configured
shared folder name and OneDrive discovery, or takes a path supplied by the caller. The old folder runtime remains
authoritative until its admitted work drains. The host reports success only after the replacement is ready, saved,
and active. A refusal keeps the previous selection and reports the underlying diagnostic, including a failed
restoration attempt. The host continues trying to reopen the previous folder if immediate restoration fails.

The Store asks the service for models and the person's name before ready. If the service is unreachable, the
Store uses the same local profile as a signed-out start, with no models, but the saved sign-in can still make
local changes. Status keeps the service error. The connection probe retries the model session every ten seconds
and applies it to the same Store. A newer sign-in revision still makes the app read-only while its session loads.
An unreadable saved folder still prevents the host from starting.

The local Store saves a heartbeat while it has work to recover. After acquiring the exclusive install endpoint,
`main.ts` tells `startHost` to ignore heartbeats left before
startup. Direct callers of `startHost` honor the saved heartbeat by default. On startup the host loads deals with
pending operations, retained replies or draft requests that may not have received a reply.
If the local first-sighting times for pending drafts from another PC cannot be read,
the Store keeps those drafts pending and uses the existing `STALE_MS` recovery timer to retry the read before
deciding whether to give them up.
Attachment recovery reads the saved carry queue when the Store is ready. A temporary read failure leaves the
saved queue and newer in-memory carries intact, and the existing recovery timer retries the read. New carries
also wait for the saved queue to load before running.
Unattended workers continue indexing, folder discovery, document refresh and Q&A log updates without an attached CLI.
Shutdown stops intake, drains pending writes and effects, and releases ownership.

`SignIn` accepts exactly one of `status`, `key`, `sso`, or `callback`. The CLI reads keys and pasted callback URLs
from hidden input or stdin. The host shares one token holder with the model connector across folder changes. A refused
key check keeps the active credential, and catalog results and the journal never retain either secret.
The host and catalog use the same wording for API-key validation failures, including malformed keys refused before
a check.

The host wraps an admitted caller in `holder.withRequest` so a call admitted while signed in can wait after its
credential is refused or expires locally. `withoutSignInRequest` keeps background work out of that scope.
When a request begins waiting, the host sends a `waitingForSignIn` frame with its request ID. The CLI prints
one stderr notice while the request is pending. The shared-check wait cap still applies, and the connection's
abort signal ends the wait.

Every command that makes model calls stops through one scope, `withStopSignal` (`src/backend/signInToken.ts`). Each
connector takes its call's signal from `callSignal`, the call's time limit ended early when that signal aborts, so a
stopped command's model calls end instead of running to their limit.

- **The request signal.** `currentRequestSignal()` is the caller's connection joined with the host's stop, which
  carries the reason "The host is closing this Punchlist folder". The host's stop also calls `backend.stop()` on every
  folder backend open or still opening (`compose.ts` owns each backend's stopping signal). Only a caller's disconnect
  and `stop host` stop work: a folder switch lets requests in flight and the old folder's work finish, within the
  folder keeper's change wait.
- **`stoppable: true` on `defineAction`** (`src/app/action.ts`) runs the action under the request signal
  (`runStoppable`). A stop is reported as a stopped failure with the real reason and the reason `stopped`, never as
  the service not reached (`runStoppableResult`, `src/backend/stopped.ts`). An action whose request has already
  stopped is not admitted: it returns that failure and starts nothing.
- **Guarded workflows** flagged `stoppable` (`DraftAll`, `ApplyQaImport`) get the same scope: `stoppableReceipts`
  (`src/app/actionConfirmation.ts`) wraps each receipt run, and `guardHostedRequest` runs the prepare phase under it.
- **Work belongs to the commands waiting on it.** Shared work (a check round on this PC, a preview read, the
  unresolved phrasing run) is owned by the commands waiting on it (`WorkOwners`, `src/backend/workOwners.ts`). It ends
  when the last of them is stopped, and goes on while another still waits; a caller's own stop always ends its own wait
  at once (`waitUnlessStopped`, `untilStopped`). Finished results are kept. A check round is owned per round
  (`checkOwnership.ts`; a round that ends for an older one drops its owners, and its commands join the older round as its owners): when its last owner is stopped, this PC's batch ends, writes `left` (and `abandoned` when no
  other PC is in the round) and stops watching; other PCs take its pieces as for any PC that left. A command that
  asked for a check waiting behind another round withdraws it (`unwanted`). Shared reads run through `store.shared`
  with their owners' stop (`sharedRead.ts`); their sign-in wait is the host's, so a refused token still waits for its
  replacement. A failed shared read is dropped, never kept.
- **Work no command waits on is the app's.** A takeover of a round nobody is in, a check the host starts (the poll
  check), a round that carries on by itself after its request gave up, indexing, descriptions and
  background watchers are created under the host's stop alone (`store.detached`), so only `stop host` ends them.
  They run outside the request's sign-in wait: background work never waits for sign-in, so a refused or expired token
  fails it as the service not reached. A chat answer outlives its request under the host's stop too, but keeps its
  caller's sign-in wait. A disconnected caller does not wait for its conversation Stop to finish. A failed Stop
  is recorded with its full diagnostic. The issues list attachment is a file write that a stop does not touch,
  so it is shared under the host's stop alone. The Store tracks all of it through its cleanup, so the host's drain
  waits for it.
- **Order of `stop host`.** The host fires its stopping signal before it waits for replies in flight, quiesces the
  Store, drains work or drains the backend, so a command still connected ends and the drain completes.

The domain helper [`mergeStopSignals`](../src/domain/stopSignals.ts) combines optional stop signals in input order.

Commands that stop with their caller: `MakeDealMemo`, `DealBrief`, `CheckAnswer`, `CheckSuggestion`
(a stop frees its pair and does not mark it failed), the issues list, checklist and unresolved previews and retries,
Q&A import, and a waiting `chat` (it answers from what it has through the existing `ai.stop`; an answer still
waiting for an earlier one in its chat asks no model and its reply fails for Retry, while the earlier answer runs on;
`--no-wait` is unaffected). `Draft all` stops its batch with its caller: workers start nothing new, drafts in flight end as ended, not
failed, finished drafts stay, and the next run drafts the rest. `check everything` ends the caller's batch calls and
waits, gives up its turn in the deal's lane when the stop comes first (`stoppableTurn`, `src/backend/laneTurn.ts`)
without interrupting the work ahead, releases its claims and busy state, and records no failed check. When it is the last command waiting on its
round, the stop ends the round's work and this PC leaves it (`left`, and `abandoned` when no other PC is in it); a
round another command waits on, or the app owns, carries on. `index deal` and `scan docs` end only the caller's wait; the start and the look go on.

Commands that end only on `stop host` are fire-and-forget command effects, which outlive the receipt and the caller's
connection: `RequestDraft` (draft questions), `Reassess` and the key-information look up. An effect keeps the stop of
the request it runs in, and only Draft all's batch dispatches effects inside one, so its drafts end with that request. A stopped effect writes no
failure and no provider log line: a draft ends as ended with the stop's reason, a look up stays due, and a reassessed
finding stays as it was. Only a call the stop cut counts as stopped: the connector or wait that saw its own call end
for the stop marks the error (`stopCut`, `src/backend/stopCut.ts`), and the failure carries the reason `stopped`
(`cutByStop`, `src/backend/stopped.ts`). A provider's own failure, or a service still busy after its retries, that
lands as the stop fires has no mark and is kept and logged as any other. The same rule holds wherever a failure might be the stop's (`endedByStop`): a suggestion check
is marked failed, a check of everything is recorded as failed, a check share's failure is kept in the failure log, a checklist
review keeps the failure in its preview, and an unresolved point search logs it.
A check batch a PC drops because it slept, rejoined, left or saw the round end is kept in the failure log with the
reason (`StaleBatch`, `src/backend/staleBatch.ts`).
Index jobs end at a file boundary on `stop host`: the file being read finishes, earlier files stay recorded. A
background description round also ends with the host, never with the read that queued it, and lets go of its claims
once every document in a group has settled.

Not stoppable: LibreOffice conversions and the meaning worker (both time-bounded, so a file being read when the host
stops finishes its conversion; a LibreOffice still running when the host dies is ended with it, see `ownedCommand.ts`
and `libreOfficeProfile.ts`), and the SDK's backoff timer between retries, which runs out in the background after
the call itself has ended.

To add a command that makes model calls, set `stoppable: true` on its `defineAction`. Create any background
work it starts under `store.detached`, a read that later callers join under `store.shared`, and give a command
effect no stop scope of its own.

For a ChatGPT, configured North or Vertex AI account, `login --sso` starts a pending authorization and returns its link.
A newer browser attempt replaces it. The loopback callback or `login --callback` can complete it. The host saves the
ChatGPT session (`local/account-session.json` in this PC's app folder, outside the shared folder) and renews it from the
refresh token at start and when the access token runs out. North and Vertex AI account state stays in memory only. When
sign-in succeeds, the caller waits for the Store to load the session before another command can use it. `Model` reports
the available tiers and saves a preferred tier locally.

Dispatch checks policy first, then the Store's sign-in guard for commands and actions that write. Canonical input
validation takes precedence over a missing or ambiguous reference.
An exact deal ID can select any loaded header. Lookup by typed name searches the person's deal list, applies the
"Project " prefix rule and compares names without regard to capitals or accents, but with written inner spaces.
If several deals match, the refusal lists each ID and stored name.
The catalog passes resolved deal IDs to actions. The chat's deal pointer (#1054) matches the stored name exactly.
Reference lookup uses deal headers. A command that needs deal records loads them after validation and rechecks sign-in
before planning. Deal edits that can change checklist items use that preparation. A rename compares the new name with
the exact name in the header. Read actions load through their existing workflows. Commands return their Store
operation ID, any unchanged marker and an `affected` list. Each entry names a record the committed write plan wrote
or removed, with the revision the write gave it (a removed record has no revision and `removed: true`); a command that
changes nothing returns an empty list. A deal, question or finding creation also returns the identity from its
committed write plan, including the assigned number for a question. Actions return their own data, including any
receipts they produce.
Hosted callers preview typed data-room paths with `ScanDealFolder`, then use `AddFolders` or `CreateDeal`.
Both writes scan any supplied paths before saving and ask for approval if the paths hold another deal's room.
`CreateDeal` also accepts a header without folders. `RemoveFolder` requires approval and supports Undo.
`RestoreFolder` uses the saved removed row. `MissingFolders` lists missing or empty paths, `LocateDealFolder`
looks for local copies, and `UseLocatedFolders` applies placements. The terminal resolves new local folder selections
against its working directory. The host checks all such paths are fully qualified on its OS before scanning, locating
or placing any folder. On POSIX, folder reads follow symbolic links before traversing parent segments, whether the path
was typed relative or absolute. Local POSIX paths use `/` as their only separator, including when they start with `//`.
Authored absolute paths and recorded folder references keep their spelling (#1885).
A preview keeps parsed input, observed records and proposed writes private to one peer and runtime, except that the
outside peers of one runtime share their receipts, so a later run of the command-line program can approve an earlier
one until `limits.receiptMinutes` has passed (an expired receipt is dropped when the next one is issued or looked up, not
at the moment it expires). A newer Q&A import confirmation for a deal replaces an older one, whichever outside
connection asked. An answer consumes the receipt. Retirement invalidates it. The Store reserves targets and rechecks
the approved records and
writes in its queue. Repository preconditions check read and write revisions at commit.
An outside caller reads a typed path locally and sends its display name and bytes in 32 MiB `catalog.stageFile` chunks.
The last chunk issues a one-use grant. Disconnect or runtime retirement drops partial staging and the pending grant.
`PreviewQaImport`, `AttachSelectedFile`, `AttachChatFile`, and `ReadChecklistImport` and `PreviewChecklistImport`
with a `path`, consume the grant after input validation, even if the action then fails. The host does not read paths
from these requests (#1739). For `ask -f`, the caller stages each file and calls `AttachChatFile` once per file,
then passes all returned
`{ doc, docId }` pairs to one `Chat` request. Chat files live in the deal or, with no deal, in the signed-in person's
own
files. `Chat` checks the references before saving the turn and keeps them in history and for retry.

`PreviewQaImport` pages the outcomes, field changes, suggestions, or unread dates and values. Hosted file previews
put the prepared input on each outcome row. Each hosted file page stages the file again, but later pages reuse
the workbook read and import plan when the source and choices match. Page one starts a fresh preview. Hosted
`ApplyQaImport` takes the reviewed rows or a staged file (`fileGrant`, read as the preview reads it). Its approval
request shows the counts and first preview page, binding the matching and numbering records. A new confirmation
for the same deal replaces the earlier one of the same peer (of every outside connection, which share receipts).
To accept suggestions, send their `rowHandle` and `questionId` pairs to `PreviewQaImport`, then send the same
choices and the returned `previewId` to `ApplyQaImport` and approve once (#1772, #1773).
After approval, apply returns the counts, operation and Undo handles when written, and an unpaged outcome for every
row, including unchanged, waiting and skipped rows. Preview and apply build row details from the same plan. Each
outcome has a source line and `rowHandle`. A question outcome has the committed `questionId`, number (`n`) and
revision (`rev`), the row's `changes`, retained cells and columns, and any match note or unaccepted suggestion.
Waiting and skipped outcomes carry a `reason`, and skipped outcomes carry the original cells without a question ID.
When rows write the same question, each lists its own changes from the preceding state and reports the final revision.

The import commits the applicable rows together. Matching uses number, exact text and sender first, then text and
sender, with live questions preferred and a matched deletion restored. Blank fields leave existing values alone.
Status comes from the mapped Status column or the explicit option to mark responded questions as Answered. A row
with no exact or accepted match creates a question. Undo removes newly created questions and takes each untouched
affected question back to its state before the batch, once even if several rows touched it.
`PreviewUndoLastImport` and `PreviewCloseSettledQuestions` page the affected questions and explain what happens to
each. Their hosted writes require approval of the selected changes (#1774).
Deal deletion captures the repository observation before asking for the name typed exactly, character for character,
and a final approval.
New work on that deal from the current install invalidates the approval, including work saved while the final
transaction waits. Other installs can still recover their work that arrived after the observation. The journal
keeps the request without its approval, so an interrupted approved write needs a fresh confirmation.
Undo rereads the active journal in the queue and checks the original operation's revision in the inverse transaction.
If the inverse lands before its journal write succeeds, receipt recovery checks the original revision and settles
both receipts together when their persisted bases still match and their schemas are supported. Newer receipts stay
read-only. Discard checks the durable revision under the lock it shares with Retry. Hosted checklist additions keep
Undo. Hosted draft batches run the approved questions while sign-in and the question bases hold.

The host reserves one pending intent per derived target key across callers. Question creation and import use an
explicit `submissionId` to key a submission, and each deal allows one check at a time. A reservation lasts until
the write finishes or, for model work, until the effect settles. Discarding a draft releases its reservation.

Draft all checks the approved question revisions before requesting each draft. A busy Q&A log retry stays bound
to the linked workbook and layout captured by its update. Each attempt reads the current merge baseline. A retry
after a successful save uses the cells from that save as its baseline, leaving unapplied workbook edits pending.
If the link changes, the update stops. After a host restart the poller can pick up the remaining workbook edits.
Conversation intake waits for the submitting account’s restored history and acknowledges the question after it is
kept on this PC. If history is unavailable, `ask` refuses the submission. A question left without an answer by a
host exit can be retried with `ask --retry` after its conversation is restored.

A stale response replacement returns the record ID, intended text, confirmed base, and the current value compared
by UseAsResponse or AcceptDraft. A planning guard, or the commit-time edit and delete guards, that refuses competing
versions returns the record ID and the alternatives it saw, including stored data, deletion snapshots, draft history,
and version markers. `conflicts` shows each alternative as a parsed record, while the stored alternatives keep their
original values.
Revision-only failures keep their existing fields. Planning refusals create no pending operation. Commit refusals
leave the target and its audit history untouched and offer no `undo`. The Store marks the pending operation as failed.
If that write fails and the journal has no terminal state, the Store keeps the operation interrupted for `retry` or
`discard`.

`ReplyRound` backs off due draft replies together when a shared write is refused. An explicit Retry Now starts a full
round at once, after any active round accounts for its tries. A successful probe while already online that overlaps a
refused round does not retry those backed-off replies before their time. An offline-to-online transition retries all
waiting replies after the current round accounts for its tries, including replies it just stopped because the folder
was unreachable.

Each install stores its local preferences and live-operation heartbeat separately from the team's shared records.
It keeps an ID for each shared folder (`install.json`, with a second copy), and an undo journal (`ops-<id>.json`).
A new install derives its per-folder ID from the OS machine ID when available and uses a random ID otherwise.
After local app data is wiped, the same PC can reuse its derived ID and rebuild its local change-file copies from
complete shared lines. A clone with the same OS machine ID has the same PC identity.
A corrupt preference or heartbeat file is set aside rather than overwritten with no record of the failure.
The local-data recovery boundary also covers folder placements and rules, profile, account sign-in and deal selection.
A damaged file moves to a named copy before defaults can be saved. The CLI reports the copy's path and decoder
cause on the command's stderr. The host reports them through `punchlist failures`, or on stderr
if the log is unavailable. If inspection or naming the backup fails after the move, recovery restores the
original name without replacing a peer. If the disk also refuses restoration, later reads report the retained
copy instead of treating the missing live name as permission to save defaults. A sole confirmed replacement can
fill an absent live name, but the retained source and live name never share an inode. The exclusive placement links
a flushed disposable snapshot where links are available and uses an exclusive copy otherwise. This also keeps
retained working files for exports, attachments, and Q&A publication independent of later in-place edits.
A retained damaged selection leaves no deal selected. For an unreadable slot being replaced, including a folder
placement, Punchlist folder setting, kept-text target or carry queue, the host retains the exact original file first.
Unrelated entries stay in place, including entries the editor cannot read. An unreadable install spare that cannot be
set aside stays untouched when the primary install record is usable.
A confirmed folder placement is saved before its derived search rule. A rule write refusal is reported in the
failure log, and folder search can learn the rule again from the saved placement.

## Storage shared between PCs

The shared store is a directory of files. OneDrive syncs those files between PCs in the automatic setup. A person
can select a different folder manually. The Windows sync status checks for the OneDrive process (#111).
The code is in `src/backend/logRepository.ts` (files) and `src/backend/changeLog.ts` (turning lines into records),
with a record's current versions in `changeLogHeads.ts` and the folding of drafts in `changeLogDrafts.ts`.
The local Undo journal and its receipt recovery are in `operationJournal.ts`, with file replay and maintenance in
`journalFile.ts`. One host owns the private journal for the active Punchlist folder. Install carry copies the exact
journal bytes before changing the install metadata.

- **Each PC appends only to its own files**, one line per transaction, in `changes-<install>-<deal>-<n>.jsonl` files
  split per deal. An append that would take a nonempty file over 1 MB of UTF-8 starts a new file. No file is written
  by two PCs, so OneDrive never has to reconcile one. A line read twice counts once. The change and check readers
  use the disk file cursor to detect replacements even when the file size stays the same.
- **State depends on which lines are present, not on their order.** Each record is a graph of versions, and each version
  names the versions it was based on. Two current versions that differ are a clash, which is kept for a person to
  resolve; the app never picks one. A question's draft is written by the app, so it folds into a person's change rather
  than clashing with it (`DraftFold` in `src/backend/changeLogDrafts.ts`). Any field that two PCs can write differently
  for the same content (a timestamp, who made the change, or the model's workstream choice) must be listed as a
  bookkeeping field in `src/domain/versions.ts`. Otherwise, records with derived IDs clash when they should not.
- **Clashes stay local to one record.** A line built on a version that hasn't arrived yet is held back until that
  version arrives, without pausing the rest of the deal. A held line more than a day old is let go and returned by
  `conflicts` as a choice (`letGoStuck`).
- **Nothing is thrown away.** Every distinct version that is not kept becomes an entry that `deleted` lists
  (`src/app/commands/keptVersions.ts`). Undo of a choice restores the deletion snapshots it displaced. While a
  conflict is open, `deleted` hides only entries or copies whose snapshots match a competing version. When a deal
  is deleted on one PC, another PC keeps changes the deleting PC hadn't seen as a recovered copy
  (`src/domain/recovered.ts`).
- **A local copy guards against sync loss.** Each PC keeps its own files outside the synced folder, and restores any lines that the shared copy loses, even when the shared folder lost all of them and the PC lost its install files too.
  The two copies are compared line by line, never by size alone. A file is skipped only when this run compared it
  within the last minute and neither copy's size or time has changed since. Appending does not renew the hint.
  Checks and the document journal write to shared storage first. If the local write then fails, heal restores its line
  from the shared copy. Conversations commit one line at a time locally and heal shares lines that could not be sent.
  Local fragments are cut by bytes before the next append, and shared fragments are marked before lines are restored
  (`src/backend/ownFile.ts`). The pending-attempt sidecar guards refused change lines (`src/backend/localChanges.ts`).
  Install ID recovery and record replay both consider only newline-terminated change records.
- **The undo journal never leaves the PC.** One checksummed UTF-8 frame contains each transaction, including both
  sides of an Undo link when they are written together. First placement is staged and flushed. Later transactions
  append to the canonical file and sync it before acknowledging success. A failed append is not acknowledged on
  visibility alone. If its exact frame is present, the owning host must sync that generation before acknowledging it.
- **Journal reads verify the current generation.** An unchanged file needs no payload read. Verified growth reads
  only the appended bytes. Replacement, shrinkage, and uncertain reads force replay from the start. An unreadable
  journal can show its last readable state but cannot authorize a mutation or a mixed shared commit.
- **Journal damage preserves the evidence.** The exact damaged file is set aside. Reads offer whole verified
  transactions. A torn tail is removed after archival. Other damage is removed on the next normal write by staging
  the surviving frames in order. If archival fails, the damaged file is not overwritten.
- **Obsolete journal bytes pay for compaction.** Once obsolete bytes cover the size of a checkpoint, the host stages
  one frame per live receipt. Each receipt keeps its revision, input and Undo links. The host reopens the canonical
  generation after replacement. File flush and atomic rename do not imply directory sync or power-loss guarantees.
- **Files are written safely.** A file that is replaced in full is written beside the old file, flushed, and then moved over it. When a sync client or virus scanner holds a file, the app waits briefly for it.
  `src/backend/temporaryFile.mjs` is the one place that does it, for every file the app keeps for itself (records, state,
  the saved sign-in, the host key, exports). Folders the app makes for itself are readable by their owner only (0700,
  files 0600; Windows applies the folder's own access rules); the shared team folder keeps the default modes because
  the sync client owns it. An export is placed without replacing anything: linked into place, or where linking fails
  (FAT, some network shares), copied to a newly created name that fails if the name exists; so nothing is ever replaced,
  and a stop leaves no half file under the final name except on a disk that cannot link. A stop can also leave the
  export's working file beside the destination. Working folders for document
  copies come from `makeStagingFolder`, and a data room copy is written under a working name and moved into place
  whole. A working file or staging folder carries the pid of the process that made it, and when the backend starts
  `src/backend/startSweep.ts` removes those whose process is gone from this PC's folders and the temp folder.
  The Punchlist folder cannot be inside, equal to, or contain a local, preference, or working folder, including through
  links. Selection refuses an overlap. A saved overlap starts in setup without relocating or deleting files.
  Use `punchlist team --folder <path>` to choose a new folder. Exports and Q&A logs stay outside app storage (#2108).
  Startup cleanup never removes the team folder, anything inside it, or an ancestor of it (#2156).
  Staging that can hold the only complete copy of a failed export or Q&A publication is excluded from the sweep.
  A leftover that cannot be removed is written to the failure log.
- **A copied install is detected**, and it stops writing.
- At startup, the app reads the list of deals first and each deal's files in the background. A deal that a person opens moves to the front of the queue.

The Store keeps clashing records in `state.conflicts`, returns the alternatives through `Conflicts`, and refuses any
write except the person's choice (`ResolveConflict`). Restoring a set-aside entry beside a choice does not supersede
the versions the choice joined, so they can stand again if the choice is undone. `sameContent` in
`src/domain/versions.ts` defines what counts as "the same". The change log orders versions the same way on every PC,
with readable versions before deletions.

Some things are left out on purpose: a coordinator, edit leases, host handover, and compaction. The design relies on OneDrive behavior that can't be tested here: programs can write in the synced folder, changes arrive within a minute, and a file changed in two places is kept as two files.

## Documents and indexing

The code is in `src/backend/documents.ts`, `convert.ts`, `libreOfficeConverter.ts`, `officeMacro.ts`,
`officeText.ts`, `wordIndex.ts`, `familyRound.ts`, `families.ts`,
`blacklines.ts`, and `storeKeeper.ts`.

- **Linked data room files are read in place.** The backend shares document records in per-PC
  `docs-<install>-<deal>.jsonl` files. Files attached directly to a deal can be copied into the shared folder under
  `attachments/`. Files attached to a chat with no deal are kept with that person's conversations. Each indexed file
  keeps its
  nonzero timestamps per place and PC, and the journal keeps the original Office property parts or PDF metadata (#1800).
- **A document's ID is derived from the SHA-256 hash of its bytes** (`docIdFor`), so every PC gets the same ID, and a citation opens the document by its content or not at all. Indexing trusts the content ID to identify the bytes extracted for local and shared indexes.
- **Everything with pages becomes a PDF.** LibreOffice uses a separate profile and shows tracked changes as markup.
  Spreadsheets stay in their native format and are cited by sheet and cell. `read files`, `read pages`, and
  `read sheets` return the source file, cited page or native cell data.
- **Indexing runs on the PC.** Supported files that can be read are fingerprinted and page-counted. Word counts
  are appended as `words` lines in the document journal, in per-PC `words-<install>-<deal>-<n>.jsonl` files.
  The journal keeps each new line locally first, notes a shared write failure and heals the shared copy when it
  returns. Replay validates rows, handles torn tails and conflict copies, and takes the latest line for each
  document in journal order. The word index (`wordIndex.ts`) ranks documents by name, path, title, and BM25 on
  their best pages, up to `limits.pagesCounted` (2 by default), without a page length penalty. A spreadsheet or
  a direct Word or PowerPoint read counts as one page.
  An index pass, an unchanged-room check, a word search, or a check for a built word index revalidates the word
  journal's file list and metadata at entry. Changed marks or an incomplete prior replay cause a rebuild of the word
  view. Per-document coverage checks use the loaded view, so entries delivered during a pass can be picked up at the
  next operation without listing the journal for each document.

  The direct Office reader indexes Word comments and PowerPoint comments and speaker notes in OOXML decks, including
  .ppsx and .ppsm. The converter supplies comment text for Word formats that use PDF conversion. The shared record keeps
  the counts, and the app reads PowerPoint annotations when a prompt sends the document. Body text supplies the title
  and document-text quote checks.
  `xmlStream.ts` reads Office body text with SAX events by namespace URI. `ooxmlPackage.ts` reads the presentation's
  slide order and the package relationships that locate notes, charts, and SmartArt. Listed slides precede unlisted
  slides (parts the content types declare as slides, or `slideN.xml`). A chart's labels and SmartArt text stay in the owning body or slide unit. Malformed body XML goes to the
  converter with its original diagnostic kept. Malformed annotations leave the text unread for a retry.
- **Indexing reports every skipped file by name.** Failed conversions are retried on the next run, including a folder
  check with an unchanged listing. A missing local word-index entry also triggers a read.
- **Document sightings outlast the file.** The document read returns the last recorded place marked gone when no PC
  sees the file. New journal observations replay after those already read even if the PC clock moves back.
  Rejected complete lines stay in their journal. Replay counts identical occurrences only once across sync copies
  and reuses its last rejection set to avoid repeating failure notes. Chat and check prompts report the count
  without including the rejected text.
- **Meaning indexing reuses extraction.** A single PDF page read keeps PDF.js line breaks for meaning search and
  separates text items with spaces for the word index. Meaning indexing takes three-line windows with a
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
  The local meaning worker runs inference, vector storage, and cosine scans in a worker tied to the open backend.
  The worker loads weights from local files on demand and handles ranks between ingestion batches.
  Replies and batch acknowledgments reset a shared inactivity window (`timings.modelCall`). When all work is
  waiting for the host to produce a document batch, the window pauses. If the worker stalls, the client fails
  the waiting calls and requests termination.
  Requests share a replacement that starts after the old worker exits and a fixed delay passes. Each caller waits
  at most `timings.modelCall` for it without canceling that replacement. Each replayable request has its own restart
  budget (`limits.aiRetries`). An interrupted document stream is not replayed, leaving the document pending for the
  next indexing pass. Shutdown gives pending calls time to finish before it terminates a worker that cannot close,
  and prevents any replacement from starting. The replayable `scoreCandidatePairs` worker request scores nominated
  pairs missing for the serving model and returns model-tagged scores. Worker notes are forwarded to the host
  failure log with their original error text and causes. Queries are embedded and ranked against local rows.
- **Meaning packs share committed document vectors.** An immutable `meaning-pack1` file is named by model tier,
  manifest-derived format key, deal scope, whole-file SHA-256, and a random suffix. A checksummed footer lists
  the full deal ID, tier, key, format, dimensions, and each document's record offset, length, and row count.
  The last eight bytes give the footer length. Discovery lists the shared folder once per pass, accepts conflict
  copies and validates only the footers. Adoption tries candidates in name order. It verifies the pack hash in
  bounded blocks, validates the document's committed frames and vectors, and copies the complete record into the
  local index. A failed candidate is logged and the next candidate or local embedding is used.
  A complete listing with a nonempty confirmed inventory publishes local records that lack shared coverage.
  Packs target about 64 MiB and keep each document whole. Record scopes and zero-row records stay local.
  A pack is never replaced. Packs arriving after a pass are picked up by the next indexing pass.
  Purge removes the deal's packs and word journals, including conflict copies and the local word journal mirror.
  Startup and later indexing passes repeat the sweep for files delivered late. A purged deal refuses new writes
  to its search files.
- **Spreadsheet cell comments are separate from the grid.** Indexing reads .xlsx and .xlsm notes and comment threads
  directly. It uses LibreOffice's workbook preview to read cell notes in .xls, .xlsb, and .ods.
  Model preparation appends notes by sheet and cell after the grid. Cited cells use grid values.
- Decision: Direct workbook reads send the sheet outline and the first page, or the whole workbook if it fits
  `limits.workbookCells`. Unshown rectangles use inclusive, one-based row and column coordinates (#2248).
- Decision: Chat and check agents name the workbook and range in the `read` tool. Drafts, memos, finding
  reassessments, key-information lookups, folder batches, checklist checks, finding verification, descriptions,
  and report classification use the `ranges` reply field with the same arguments. The read ends when the model
  requests no new range.
  Attachments have separate keys for each page, and citations use the workbook ID and all cells shown (#2248).
- Decision: Issues-list imports and report reads use the same range loop to read every remaining rectangle and
  join the results. Citations are checked against the grid of their round. Issues-list points are deduplicated by
  place before numbering. The upload-and-index route receives the full grid and comments (#2248).
- **Folders are checked again** every `timings.folderCheck` (`freshen` in `src/app/folderWatch.ts`).
  Only changed files are rechecked after the settle interval. Files still changing are named and deferred while
  settled files are indexed and their counts are saved. A deferred file keeps the listing incomplete and is
  retried at the next look. Missing word or meaning coverage returns through the normal indexing pass, including
  attached files in deals with no linked folders.
  The requested meaning model replaces the serving model after a complete listing and either a completed
  embedding or a reader-reported extraction failure for each document. Documents with failed extraction stay
  unembedded and are retried. A successful read without text commits zero vectors. Inference failures leave work
  pending and missing model files pause meaning extraction for the session. A corrupt manifest recovers from a
  verified complete generation when one exists.
  An empty eligible inventory keeps the current index. A complete non-empty inventory prunes departed documents.
  The pass releases the encoder when it settles, and backend close closes the meaning index.
- **A document leaves a deal only when a PC sees that it has gone** (`spot` in `documents.ts`):
  - A folder that is out of reach, empty, or closed to this person removes nothing.
  - A PC can report a departure only for a place it saw. The departure supersedes all earlier sightings at that
    place. A later sighting restores the place, including when the other PC's listing is unchanged.
  - Candidate ranking uses standing local sightings without removing search entries, and the search note counts
    omitted candidates. An attachment needs no local sighting when this PC can read its matching shared copy.
  - `selectEvidence` resolves named document IDs against the journal, independently of the candidate ranking and
    call width. It preserves unknown and unreadable inputs, and distinguishes confirmed departures and removed
    folders. A named folder read covers the folder, including files sighted only on another PC.
  - A preparation token carries deal and source identities even when file IDs are copied or a conversation is reused.
    Dispatch and citation acceptance check the live files through `confirmPresent`, sharing folder walks within the
    same deal. An unavailable explicit source that has not departed is named and generally withholds the dependent
    judgment. Narrow, unrouted Standard placement may settle on surviving own evidence if no named input is
    unresolved. An existing required selection hold is not bypassed with no surviving own evidence, a wide
    selection, or an unresolved named ID, including a departure alongside a separate loss. A routed replacement
    waives only the exact IDs already routed and still holds for a new nondeparted loss. Live dispatch and
    acceptance checks still apply. A departed source ends the dependency and is named in the verdict, the
    reassessment notice, or the memo summary. Chat can answer from a subset, with its explicit omissions named.
    The memo checks the required evidence for all ratings in one batch per deal before sending findings for rating.
  - Verification carries the previous conclusion into the next batch and uses the final conclusion. A comparison
    and its identified clean draft travel together. Provider failures retain their original error.
  - Quote reads locate the file before using cached text. Conversion reads a snapshot of the verified bytes.
    A risk group remains without a write-up if none of its placed citations survive.
  - Provider store upkeep removes known copies whose shared journals no longer record a standing sighting in any
    scope.
  - `docs` and `status --deal` use the document read state independently of the latest check.
- **Families nominate candidates and check evidence.** `familyEvidence.ts` collects the shared signals and
  `familyGroups.ts` uses them (word sets through the banded MinHash in `familyBands.ts`) to nominate connected
  components across folder layouts. `familySettlement.ts` checks
  rendition and revision evidence from nominated text and markup. `familyOrder.ts` establishes order from version
  and date evidence. A family records verified latest and last complete versions separately when established.
  Text agreement settles a revision pair without the model only when the documents state a version order.
- **Only unclear evidence goes to a bulk slice.** `familySlices.ts` packs candidates and their sides within the
  model's input and reply limits. When a revision group exceeds those limits, the round batches its candidate pairs.
  It checks the complete reply, handles and evidence before saving the result.
- **Families replay checked pairs and settled groups.** The document journal accepts family outcomes and model-tagged
  scores from `families-<install>-<deal>.jsonl` files. Each outcome covers the pairs it checked. Its fingerprint uses
  only its members' evidence, the rank of their file times and saved score snapshot. A file this PC cannot read stays out of the current round and
  is retried next round or after restart. Other readable pairs settle normally. A missing page read holds only the
  comparison that needs those pages. Formats without family text are never nominated. Each PC applies its own access
  when showing verified results, and explicit family links and unlinks take precedence.
- **Descriptions share a retry policy.** One timer per deal tracks the earliest waiting retry. The watcher
  rebuilds that deadline from saved attempts, and deal deletion clears it. A dispatch without progress waits
  for a watcher tick unless the attempt changes (#434).
- **Comparisons keep their side roles.** `familyComparisons.ts` verifies full and changed-pages-only attachments.
  `blacklines.ts` uses the clean later draft as a reading dependency when present and records verified
  comparison-only backing separately. The [provenance rules](blackline-provenance-design.md) cover source gates,
  pending PDFs, missing sources and report treatment.
- **Search covers indexed documents.** Search uses the document's description keywords as evidence. The model is
  not asked for per-document defined terms or synonyms. The built-in synonym library expands queries unless
  `search.builtInSynonyms` is off. Names and paths are searchable but do not supply new synonyms.
- **Descriptions are queued when documents are read or their family is listed.** The existing description
  stores the model's exact quotes and pages for the version and date written inside the document when present.
  A check or search can continue while descriptions run in the background (#1799).
- **Uploaded files have a retention limit.** On routes with a provider file store, the app uploads documents when
  first needed and removes its least recently used files when it exceeds `limits.storedFiles` (500 by default). On
  a call answered 404 that still sends a file the store has since taken out reads the file again from the source its job
  noted when it was given the file (`issuedFiles.ts`, `sourceReread.ts`), uploads it again and repeats once
  (`fileRecovery.ts`), after checking that the sources of the other files it sends are still in their deal. The
  caller keeps the ids it was given; a later call holding them is answered 404 again and put back from the store's
  list without another upload. A kept conversation's later turn that sends no files and is
  refused 404, or a repeat that the conversation refuses for a file again, ends that conversation as lost: the caller
  carries on in a new conversation with its transcript, where the model asks for a document by id again as it does
  after any compaction, and a call that sends a lost file puts it back as above. The service does not name the
  file it lost, so a 404 with another cause also ends the conversation; a 404 with the code the service documents
  for a missing agent is raised as it is. A copy another PC uploaded is waited for
  (`ModelService.ready`) before its first use here, and one the service rejected is replaced.
  Inline routes cache documents locally and refuse one the keeper rotated out as a 404, so the same recovery applies.

## AI calls

The code is in `src/backend/ai.ts`, `agent.ts`, and `lenient.ts`.

Each model command records the document fence codes it issues, including codes in shared text and tool results.
The complete and conversation reply checks reject echoes with the existing retry policy, including the reads
used by key information and workstream matching. Codes from earlier commands in a kept conversation are not
recorded for a later command.

- **There is one way of asking.** The app picks a handful of documents (`limits.docsPerCall`, 8 by default), uploads them or sends them inline according to the provider route, asks a question, and reads a JSON answer.
  Larger sets of documents are batched across calls. When a check splits items into parts that repeat a document
  batch, direct Claude requests a cache breakpoint on the last document, before the varying prompt (#455).
- **Choosing the handful.** Nothing is picked by words. A draft, a memo summary and a memo risk read what they must have
  (attachments, a finding's own documents) and the documents the check agent chooses to read (`findFor` in `ai.ts`,
  the path a finding's recheck takes). A blackline and its clean draft stay together in a batch, even when the pair
  alone exceeds the cap. Overflow and the remaining halves of a refused optional batch are read before follow-up
  searches, even if the first answer asks for nothing more. A finding's recheck reads what the finding cites, the
  arrivals named for it, and the agent's reads.
  A reassessment batches the finding's indexed citations first, then all the agent's reads. Each batch revises the
  previous body and receives its fitted sources. Citations are validated against the documents sent so far.
  The explicit pages skip the `need` follow-up search. An incomplete read leaves the finding as written.
  The chat's search reads a page of the agent's own search ranking as it stands.
  A finding's recheck has no per-target document cap and batches its evidence at `limits.docsPerCall`.
- **The deal is the retrieval boundary.** A question on a deal reads only that deal's documents.
- **Citations are checked against the documents sent.** Cited model replies give paragraphs as arrays of
  sentence units. Code checks the structure and each unit’s source numbers or explicit absence (`citationUnits.ts`).
  Sources still require a document, an existing page or spreadsheet cell, and a quote. The wire units render to the
  existing marker text. The marker parser recognizes `[^n]` and `[^absent]` except before a colon.
  Writes validate attached citation pieces against their own source lists. Plain-text readers omit those pieces,
  preserving literal marker text and quoted response wording. The quote check (`quoteCheck.ts`) matches Word
  (.docx, .docm, .doc, .rtf) quotes word for word against the file's own text, or against the shown page
  when the control-file switch `quotes.wordText` is `pdf`.
  For .doc and .rtf, the converter supplies the document text and omits headers, footers, and footnotes. These formats
  are confirm-only. A match gets `quoteConfirmed` and a miss leaves the quote untouched. A page that gives no text
  (the converter cannot supply it, the place is not there, or the read fails) gets `quoteUnchecked`. A read that
  throws is asked again up to `limits.aiRetries` times, and each try's error goes to the failure log.
  Spreadsheet quotes are matched against the cell.
  The app compares spreadsheet citations by deal, document, parsed worksheet name in lowercase, and cell coordinates.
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
  after Standard fails twice. Chat can use Thorough if that tier is enabled.
- **Earlier responses for a draft** are found by the chat agent's own loop (below), run on the fast model with a kit that holds only the questions a draft may reuse (Answered or Closed, with a response, not the one being drafted) and no documents. It searches the Q&A log with its own words and answers with the ids of the questions that already ask what this one asks, one to a line, or "None.". An answer given before a completed search, or in any other form (words around the ids, a question number, an id of a question it was not given), is asked again like an empty reply, and fails the draft when every try does the same; the ids it names are kept as written, never read back from their numbers. A draft with no such question makes no call, and a run that fails or runs out of turns fails the draft, so a draft is never made without a search that could not be completed (#1571).
- **The check agent** (`src/backend/agentCheckLoop.ts`, tools in `agentCheckTools.ts`) is the chat agent's loop turned to a few checklist items at a time (`limits.checkBatch`, 4) on the fast model, with `open_folder` (one folder's direct contents), `find` (the whole tree by names, paths and summaries) and `read` (documents attached whole). It picks nothing beforehand. Each item comes out satisfied, a finding or a gap with its search trail, and its answer is the item's look. A failed run leaves its items not settled, never gaps, and calls to the service that fail are retried by the same machinery as every other call.
  Each item is listed with its section and subsection headings in square brackets (`checkLine`).
  Folder listings and searches show family clues for each draft, including its name, folder and stated version and
  date, with file dates and properties as supporting evidence. Family order identifies verified latest and last
  complete versions when established. A read of a different draft names the person's chosen current when present.
- **Parallel model work** (`src/backend/modelGate.ts`, `jobRunner.ts`, `askInOrder.ts`). The connector wrapper
  takes a permit for each `complete` or `converse` and returns it when that call finishes. Sign-in, listings and
  file operations can run while callers wait. A separate job queue admits drafts, unresolved-point searches,
  descriptions, checklist runs and memo write-ups. Both queues use `p-queue`, share the adaptive
  `limits.modelAtOnce` limit and prioritize interactive work. Jobs can fan out to model calls and attempts to
  start a nested job throw. Priority applies to queued work. A running job is never interrupted to make room for
  higher-priority work, so a check started during `draft all` waits for draft jobs already using the available slots.
  Indexing retains its own file-copy limit.
  Checklist and memo jobs hold their slots through placement, which bounds the ordered results waiting to be
  written. A failed ask or placement ends new asks, and started asks drain so their usage and secondary errors
  are kept. The standard model's reads (`settleOwn`) share per-model sizing state and stay serial inside
  placement. Check runs begin together and can each step down when a model refuses tools. Later runs reuse the
  learned tool mode. A folder that opens during overlapping runs can cause an item to be searched again.
  Busy replies halve both limits once per burst and pause new calls for the retry wait. The limit rises by one
  after 25 clean runs, at most once a minute. A request's stop removes its waiters from both queues (#2009).
  Claims, the per-deal lane and the round guard stay in force.
- **Model call log** (`src/backend/callLog.ts`). With `debug.callLog` enabled (the default), the connector wrapper records
  one row per logical call in the local numbered log. Rows include the run, step, item, agent, provider, model,
  start, duration, queue wait, attempt count, reported token counts, and any error text or rejected replies.
  The call log is written without a flush per call.
  A call covering multiple items records their IDs as a list. `punchlist calls --run ID --step NAME --item ID`
  matches any item in that list. Usage totals continue to come from the
  separate usage log.
- **The chat agent** (`src/backend/agent.ts`) works in turns on the model the person chose, calling its `search`,
  `read`, `folder`, and `brief` tools until it answers, within `limits.chatTurns` turns (a turn is one model reply,
  however many tool calls it carries); a tool call that a tool
  declines (no query, an unknown tool, a folder or page that is not there, arguments that could not be read) is
  remembered by `ToolFailures` (`agentFailures.ts`), and when the same call is declined twice the next turn is the run's
  last (the check agent's loop does the same). Before its first turn, code attaches the files given with the question (a
  finding's own documents among them); from the first turn the model chooses whether to search and what to search for,
  and `limits.chatTurns` is at least 2, so that a run can use a tool and then answer. Search comes a page at a time.
  Findings, Q&A and document search with meaning off use keyword scoring. A document page is the next batch of the
  ranking, at most `limits.docsPerCall`, cut as a folder read's batches are (a blackline with its clean draft), which a
  helper on the fast model reads with no pick of its own, naming any it could not open, and findings and Q&A come
  `limits.searchPage` records a page, each whole, or fewer when that many would use more than half the room left
  after the fixed instructions and question context, measured in UTF-8 bytes. A search of everything shares that room
  across all three kinds and names any page that must be requested separately.
  What one folder read hands back, heading and all, is bounded by half of what is left of that room once what the model
  holds is counted, a kept conversation's tokens among it (`AgentRun.room`), never by a fixed size; the folder reads of
  one turn each get an equal part of it. The model asks for
  any page. `brief` pages the open-findings briefs (`dealBrief`), written once until a finding changes.
  **Several calls a turn** (`src/backend/agentCalls.ts`, in both loops). A reply is read as tool calls and an answer
  (`turnOf`): natively as every call it carries, in the reply text as one object or one JSON list of calls. A badly
  shaped list, several separate objects, a call with other JSON loose beside it or a list of two answers is asked
  again with the reason (`callsProblem`); an answer beside calls
  is told it was not used. `runCalls` runs every call inside its own `CallScope`, which holds that call's declined
  flag, rerun and room share. Reads, folder reads and `add_questions` write shared run state and run one at a time in
  call order, as one part of the inner fan-out pool; the other calls are parts of their own, side by side, and model
  calls inside tools take the per-call permit, so `limits.modelAtOnce` bounds them all. Results enter the ledger, and
  go back one per native call id, in call order whatever order they finish. A call's own error is its result (the
  provider's exact text kept, and sent as `is_error` to Claude, the only service with a field for it); an
  unreachable service, a quota error, a document access failure, a checklist refusal, a stop cut or an unreadable Q&A
  log ends the run after the started calls finish. A kept conversation stores every call id of
  its last turn (`ModelThread.calls`), and its next question answers each.
  Each tool result is appended to a run ledger. Before sending a turn, the budget counts the full request or the
  kept conversation plus its next message. Compaction summarizes older results without deleting them from the run,
  keeps the newest result verbatim, and starts a fresh model conversation. The compaction target can be exceeded
  when the required research still fits the model's input limit. Summary calls are counted in usage.
  Stop aborts the tool scope, including in-flight reads, without aborting the final answer turn.
  Finished replies keep their ending and any separate notes. Quiet documents stay unlisted on later questions.
  Its steps are available live through `chats` and kept with the answer. The answer may carry an `offer` (open page,
  add unresolved, log question), which `src/app/answerOffer.ts` checks against the deals and the conversation, keeps with
  the answer, and returns with the reply. The host exposes
  `ask` and `chats` for submitting questions, reading replies and research, and listing saved conversations.
  With meaning enabled, chat interleaves each deal's scored segment and then each deal's unembedded tail. Its
  research step and both model-facing texts report full-query ranked and unranked counts before paging. The
  page reader keeps whole documents, clean-draft context and existing citation assembly. A missing model uses keyword
  ranking instead. Other meaning rank failures report a read error. The backend takes the meaning index through an
  optional composition dependency.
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
  sweep, takes over an unfinished round, and, only to carry on a first-pass round a person started, starts a first pass after it marks a dead PC's
  first-pass round abandoned.
  Each shared round's tick, at the same interval, runs that PC's share of the round.
  The folder watch (`timings.folderCheck`) lists each deal's folders; a listing that changed re-indexes them. Each
  round also pays the lookup and first check a deal owes after indexing (`autoRunTick`).
  Retries only continue work already started.

## Checks, and how PCs share them

When a run indexes documents, the host owes the deal a key-information lookup and then a first pass
(`CheckNewDocuments`, the `check new` command). The owed follow-up is a record in the PC's local store
(`src/app/autoRun.ts`, key `auto-run:<dealId>`). A first index and a person's `scan docs` make it payable at once;
documents the folder watch finds make it payable once a later poll finds nothing changed. `autoRunTick`
(`src/app/autoRunTick.ts`) pays it: the lookup (once per deal, `keyInfoAt`), then the first pass when a checklist
exists. It runs when a record becomes payable, in each folder-watch round and when the host starts, one payment a
deal at a time. Model calls already retry quietly, so the payment has no retry count of its own: a failure keeps its
exact error in the record and waits for a host start or a run that finds documents, except a service that is away,
a check already running and a wait, which each round pays again. A look made by a check owes like any other look:
the first pass that follows finds nothing new and makes no model call. `--auto-run=false` skips one run's follow-up.
When the host starts, each ready deal that is open and not declined (`declinedAt`, `declineFirstIndex`) owes the
follow-up at once (an owe that waits for a quiet poll still waits), so a run the app was closed in the middle of is
finished; the check follows only the documents that finished checks did not cover, and a lookup that is done is
skipped. A declined run writes `declinedAt` when it starts or is
joined, and a lookup or a check clears it. A later run that finds documents owes the follow-up again. The lookup
does not need a checklist. The follow-up settles, runs one
payment a deal at a time, runs again when more changed meanwhile, and keeps a failure without retrying it. The folder
look is a poll (`timings.folderCheck`), so nothing waits on a file event.
Once a lookup reads documents successfully, the deal's `keyInfoAt` marker is set.
A failure does not change the marker, and `status --deal <deal>` reports the reason. Two PCs that start before
either applies can both pay to read the documents. Only one completed lookup is applied, so the two reads do not
add duplicate lines.

To chain them again (for example a GUI that looks up key information and then checks when indexing ends), call
`LookUpKeyInformation` and then the check from the Store once the deal's stage becomes `ready`: the stage change
is written by `recordFinishedIndexing` in `src/app/indexing.ts`, and a folder look that finds new documents
records its counts in `recordLook` in `src/app/folderWatch.ts`. Both are the places that used to start the lookup.
The check reads the deal's parties when it starts, so a chain runs the check after the lookup's result is
applied. A check does not wait for a lookup that is still running.

The first check checks a deal's documents against the checklist. A person can ask for another check, either quick or deep. Each item comes out as satisfied, a finding (with a source that opens), a gap, or not settled, and a run never stops to ask anything (`firstPass` and `checkAll` in `src/backend/ai.ts`).

The fast model leads every check but a deep one.
In a first pass, a quick check, or a check of what was left out, the fast model looks at a settled item against
the documents it was settled on when they can be sent. The fast model reads named arrivals with the item's own
documents, including for an item with no baseline. An item's evidence has no per-target cap. Each checklist read
call carries at most `limits.docsPerCall` documents. Items with identical chunks share calls, and the item's
replies are combined in code.
If a document drops out of reach while sending a group, checklist dispatch records the exact reason for the
items that chose it. It rebuilds the shared request from the surviving evidence and confirms those documents
again before sending. Items that lost all their evidence are left out of the resend (#417).
The check agent can search for items with no baseline or whose settled documents cannot be sent.
A look is a `looked` line in the round (`rounds.ts`) with the documents it cited or was sent directly, so any PC
can settle a flagged item from the log alone. The round plan starts
items at `glance` for a first pass, quick check, or check of what was left out, and at `check` for a deep check.
A new item the look passes is written as a result; a finding or a look that could not tell is flagged, and the standard
model settles it on the documents from the look, with any named arrivals, once every look in the round is in.
Every item the look leaves as an open gap is searched for again by the check agent on every check, even when the
documents have not changed. The standard model also settles a spot check of the ok passes again: as shipped a flat five (`limits.samplePercent`
0 and `limits.sampleLeast` 5 in the control file, written into the round's plan so every PC draws with the ones it
started with), drawn by hash of the round id and the item so every PC draws the same, and a
sampled item's later line replaces its pass.
A deep check skips the look and has the standard model judge every item.
A recheck of chosen items is a round of its own kind, `items`: its pieces are the chosen items at `check` (an item
with a finding contributes that finding), so it skips the look and the spot check as a deep check does. It is never the
check of everything: it serves no request and no round serves it, it never ends for another round, it writes no
full-check line, leaves out the documents of its `done` line, and `leftOf` skips it, so the last check, its date, the
offer to check in depth and what the last check left out stay as they were. It waits behind any open round without
leaving a `wanted` line.
A finding the recheck raises is set against earlier responses on its own: no
other finding is marked and no mark owed is paid. Chosen items with nothing left to read (a deleted finding) are
refused before any line is written.

Results go into per-PC `checks-<install>-<deal>.jsonl` files, ordered by a running number rather than by the clock, so every PC shows the same results. Each check runs as a round (`src/backend/rounds.ts`): one shared run of checks on one deal, which every PC with the deal can take part in. The PC that starts a round writes the list of pieces of work. Each PC works out its own share from the same lines, using rendezvous hashing over the members that are active. Work that costs a model call is claimed first, and a member that is quiet for 15 minutes has its work taken over. If every member leaves a round, any PC that has the deal open and holds its documents finishes it. Rounds never combine. Every look, a PC whose round has an older open round of the same kind (the lower round id, a recheck of chosen items never counting) ends its own with `abandoned` naming the older one, and the commands waiting on it join the older one as its owners; what the ended round wrote stays in the log, and a batch still out in it writes nothing more.

Before the next result write after a model reply, the batch checks the shared log to see whether its round is still
open. This includes replies from both standalone requests and kept conversations.

A failed share keeps the cause in the local failure log when the log is on. Only an unreachable model service is
reported as a service outage. Read failures reported by the Punchlist folder and system errors from its files name
the folder. Other errors report a failed check part with the exact cause. Sign-in and spend caps keep their own
messages. The share uses the same retry schedule (#457).

New documents or responses go to the fast model, which says what they could change (and, for the latest drafts among
new documents, describes them in the same reply), with the standard model confirming any doubts, before a finding is
marked to reassess. If a response-impact request exceeds the model limit, it splits across responses and findings.
Only completed pairs are recorded, so later checks can pick up the remaining pairs.

Every issue that an outside advisor raises in a report becomes a finding, whether or not a checklist item covers it
(`src/backend/reports.ts`, `reportRead.ts`, `reportsKit.ts`). A background sweep runs in two steps after a round or first
pass, and once each time a PC starts. First, the fast model sorts paths it has not seen into reports. Then the standard
model reads every available draft of each report, with family clues, prior draft results, and the deal's findings in
view (an open finding's words beside its title), so that an issue already covered cites the existing finding
instead of raising a new one. A term the advisor only records is not an issue. A document the report relied on that is not in the data room is raised once, worded as resting on the report. Each step is claimed
and logged in the deal's check log, in the same way as describing documents. Each issue is its own finding, with its
own ID and the ID of the report that raised it, so two issues of one title never share a finding and a finding is known
as its report's. A read that stops partway keeps the issues it raised, and the next read lists them as covered. A
report is claimed while it is read, and the claim is renewed for as long as the read runs.
The other order is the same job: when an item's check raises a finding, `src/backend/findingCoverage.ts` asks the
issues-list sort (`issuesListSorter`) whether an open report finding is the same issue. If so,
`citeFinding` gives that finding the item's id and the check's sources, the item names it, and its line keeps the
check's own words. Otherwise the item's own finding is written.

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
- **A deal's items** (kind `item`) are added and kept in the record store. An item's ID is `i_` derived from the deal
  and its wording's `key()` (the app's name rule: edge spaces trimmed, capitals and accents ignored, inner spaces and
  punctuation as written). The wording, `from` (the
  list and its `rev`), and the section are bookkeeping. Turning an item off or on and marking its resolution are
  content changes. A bookkeeping write or a base-free re-creation of the original content gives way to a concurrent
  edit of that item. Diverging content changes keep competing versions for a person to choose (#2, #19).
- **Items are added** when a deal is created; when a deal gets a new structure, sector, or technology (in the same
  change); by a bring-in; and by `add items` when the master checklist's lists hold items the deal lacks (`items
  --offered`). The offer exists only for a loaded deal that is not marked Closed and not in two versions, and only
  while this PC's copy of each list the items name is at least as new as the `rev` they name (`offeredItems`). Picking
  another list swaps lists: items that only the old list held are turned off and marked `offBySwap`, and they are
  turned back on when a list that holds them returns.
- **Order:** Items are ordered by layer (general, structure, sector, technology), then in the order of the master
  checklist's lists for that layer (`orderItems`).
- **`items --standing`** reads its rows and filter counts through `src/app/checklistView.ts`. Each gap includes the
  check's `need` and its Asked questions with their numbers, permanent IDs, and plain responses. Use the need and
  response with `check answers` to request advisory judgment.
- **The checks** read a deal's items that are turned on, in this order. A deal with no items is checked against the checklist the backend was given.
- **Links:** A question records the item it was asked for (`linkedItem`), which is set when a question is asked from
  an item (`AskOrigin` of kind `checklist`, with an item id) and by `add unresolved`. A finding raised by a check
  records its item (`itemId`). A check matches a problem to a finding by its item, never by its title, and a reworded
  item is a new item. A finding names its item by that ID or, failing that, by the check line that names it
  (`findingItem` in `src/app/state.ts`).
- **An item's standing** (`itemStanding.ts`) excludes turned-off items from counts.
  - An open or conflicted finding makes the item `finding` even when a later row omits the link. The row's
    own open or conflicted finding takes precedence. A closed or deleted finding affects standing only when
    the row points to it.
  - Otherwise, a resolved mark makes an active item `person`. A not-resolved mark makes it a `gap` with the
    recorded reason.
  - An unmarked item whose row names a closed finding is `person`. If that finding was deleted, the item is
    `gone` and still needs to be resolved.
  - An unmarked item with no finding result shows `satisfied`, `gap`, or `open` (not settled or not checked).
- A direct gap question requires `gap` standing on an active item when saved. A saved finding draft keeps
  its original finding through a recheck or turn-off.
- **`mark items`** checks the selected item and source, then writes `Item.resolution` through `ApplyItemResolution`.
  A resolved mark cites one document ID with an optional page, question ID, or note. Clear removes the field.
  The operation records actor and time in the audit and uses the previous field value as the Undo inverse. The
  write checks the item's revision and any cited question's revision. Standing reports unavailable sources with
  the original reference, and shows the current response text for a response citation.
- **Answer settlement** runs after a response commits or an answered question is linked. The app checks the
  response against the gap's item and recorded need or the finding's title and detail using the same judgment
  as `check answers`. It sends only the criterion and response text to the model. A repeated response to the
  same question and target gets a new judgment when the criterion changes. A full answer with a reason
  writes an `ApplyItemResolution` response citation or closes an open finding through `SetFindingStatus` with a
  note naming the question and quoting the response. Automatic marks use the `person` standing. Both writes
  have Undo, preserve existing marks and closures, and refuse changes to the question or target during judgment.
  Loading or reloading a deal does not trigger settlement, and changing or withdrawing an answer does not reopen
  its gap or finding.
- `close settled` runs `CloseSettledQuestions`. The app rereads the rows just before planning. The preview shows
  each eligible question and its settlement basis, including a resolution mark's citation. Source availability is
  reported separately on standing. Approval checks the item and finding revisions behind the settlement. If any
  selected question is no longer settled, none are closed. Each close is one change with one `undo`.
  `PreviewCloseSettledQuestions` pages the questions it would close and, as `out`, those it leaves out and why.
- `add unresolved` (`PreviewUnresolved`, `ApplyUnresolved`) reads the rows again before writing and applies one change
  with one `undo`. The fast model phrases questions for gaps and open findings that do not get a link offer. It works in
  parts sized by `inParts`, and each call gets only the shared quiet retry. Points a reply left out are asked again as
  a part; a part that brings nothing is split down to single points. Points still without a question are counted and
  offered with `retry unresolved`.
  Before phrasing, the model searches the Q&A log through the agent’s Q&A tool (#1961). The pool is every question
  not already linked and not in two versions, answered or not.
  It proposes a link only when the question clearly asks for exactly what the point lacks. Four workers search
  points, then code validates the permanent ids in point order and offers each question at most once. Deal status
  shows how many searches remain. An exhausted
  search goes to `retry unresolved`, not to phrasing. Preview writes nothing, and one confirmation approves the whole
  apply.
  The apply rechecks each link against the exact point and question shown (#88).

  The agent combines keyword and local meaning rankings for Q&A and findings. The existing worker indexes question
  text and responses, and finding titles and bodies, separately from the document inventory. When the meaning engine
  is absent, the keyword ranking is used.

## Q&A log, imports, and the memo

A linked workbook tab matches by name, ignoring case. The selected heading row and mapped headings still match
as written (#2311).

- **The Q&A log** (`src/app/qaLog.ts`, `src/backend/qaLogs.ts`) is the team's own spreadsheet. The deal records its
  location and selected columns. An update reads the log as it is, works out the cells to change
  (`logWrite` in `src/domain/logWrite.ts`, using the import's exact row lookup), and writes them into a copy
  (`editLog` in `src/backend/spreadsheets.ts`). It checks that only those cells changed, moves the live file to a
  recoverable working name, verifies a dated copy of the replaced bytes, and claims the live name without replacing
  another writer's file (`src/backend/qaLogFolder.ts`). Once published,
  the save moves its own aside into the archive's Moved workbooks recovery area only if the dated snapshot
  still holds its bytes. The original inode stays there because an already-open handle can still write to it.
  Retained-edit reads check every recognized archive for these originals, as well as workbooks beside the live log.
  After a refused publication, the verified dated copy stays in the team's archive (`01. Archive` by default).
  Failed partial copies remain in recovery because a peer may still be writing through an open handle.
  A peer replacement caught by isolation is restored without replacing another file or reported at its retained
  path. Before a linkless write, a shared receipt records the complete workbook hashes.
  The receipt is placed whole. Readers reject changing snapshots and settle only exact full-hash matches.
  On a share without hard links, an interrupted publish can leave a partial workbook at the live name.
  The complete staged copy is kept and named alongside the original error. Recovery never moves an occupied name.
  A usable live workbook needs no staged copy. An authorized restore claims only a free name.
  Only the publisher removes its own settled metadata and confirmed redundant stage. An unconfirmed stage stays
  until someone verifies another complete copy and removes it. Settlement never deletes the only complete copy.
  A save holds the log's edit lock (`editLocks` in `src/backend/qaLogEditLock.ts`) only for the write (staging,
  move, archive and publish), taking it right before and releasing it in `finally`; preparing the edit takes none.
  The lock is LibreOffice's: the native lock file beside the real file (symlinks are resolved) for every format,
  plus the Office-style owner file for XLSX and ODS. One test, `ownLock`, decides from a lock file's content whether
  it is ours (the native lock's user, host and profile URL; the owner file's name), on every path: acquire adopts a
  leftover of ours, release reads each file of the claim and removes it only when it is ours, and `whoHasOpen` skips
  the files that are ours. The identity (user, host and the real local folder's URL) is built once by
  `editLockIdentity` in `compose.ts` and travels as `locks.identity` to `whoHasOpen`, `busyLogSave` and the
  restore helpers; with no identity every lock file is foreign. Acquire refuses, with an error and nothing created,
  a lock file whose bytes `ownLock` would not take as ours when read back (`mustReadAsOurs`).
  On Windows (`holdsLockFilesOpen` in `src/backend/qaLogDeleteOnClose.ts`) acquire creates each lock file with
  `O_RDWR|O_CREAT|O_EXCL` and `_O_TEMPORARY` (0x40, libuv's delete-on-close), writes and flushes it through the
  descriptor and keeps the descriptor in the claim (`HeldLockFile`); release closes it after the check by content,
  and the OS removes the file, also when the process dies. Elsewhere the files are staged and placed, and an adopted
  leftover is removed by name on every platform.
  `saveLog` checks that no other lock file is present and that the claim's own files are still there and ours at
  its start and again just before the live workbook moves (`lostOwnLock`), so a program that opened the log
  meanwhile stops the save with `reason: 'busy'` and changes nothing. The same checks (`busyLogSave`) also open the
  workbook for writing and close it at once (`inUseByAnotherProgram` in `src/backend/qaLogInUse.ts`), so a program
  holding it as Excel does (a sharing violation, EBUSY) makes the save busy; `openLogWait` in `qaLogs.ts` runs them
  for an XLS or XLSB log. A move of the live workbook refused with EBUSY over unchanged bytes is busy as well
  (`moveLiveLog`). Other stops (a changed stamp or publication) carry `reason: 'conflict'`.
  Stamp, read and refresh take no lock unless they restore a missing live workbook: `logPlace` finds the restore
  first (`pendingRestore`, which writes nothing) and holds the lock only while it writes, skipping it when the lock
  is busy. Closing the backend waits for a write in flight to release it.
  An edit saved just before the move is merged back cell by cell
  (`mergeKept` in `src/domain/keptMerge.ts`), with rows lined up by the import's exact lookup
  (`matchQuestions` in `src/domain/qaMatch.ts`).
  Import and log updates read the entire table before matching. Spaces count as question text. A date settled by
  neighboring rows carries through to the saved edit and the next comparison. The workbook responder supplies
  the author of a new answer. An existing Response origin column follows the export label when a response changes or
  the app appends a question.
  The linked-log lookup also recognizes the last-written wording and sender and the workbook's own row number. The
  update and `log` list unmatched workbook rows (excluding spacers) and matched rows with a status, priority, or
  response the app cannot hold.
  Those cells stay in the workbook, and the rest of the row still updates.
  `watchQaLogs` in `src/app/qaLogWatch.ts` polls the workbook stamp and waits for app edits to settle using
  `timings.logRetryEvery`. If an update finds retained edits, it schedules one follow-up even if the workbook stamp
  stays unchanged. The host runs it automatically. `log` shows status and pending placements.
  `log --folder` creates or relocates a log. `log --adopt --path <path>` links an existing spreadsheet the app can
  update.
  `log --retry` retries a busy log.
  `place edits` re-reads the workbook and checks the retained file hashes before applying the submitted choices.
  The link stores the chosen mapping and headings with their worksheet positions. The update resolves the mapping on
  the file it read before planning writes (`src/domain/qaLogLayout.ts`). A selected unnamed column prompts for
  remapping. Retained cells also follow exact headings across saved versions. The write uses the mapping resolved
  before retained edits are applied. A log edit wins a simultaneous app edit to the same cell. The take and the
  displaced app snapshot share one commit and one Undo. A matching entry already under Deleted keeps its metadata
  through the take and its Undo. `MarkQuestionsSeen` saves all new marks in one local preference update, so it
  does not clear a Changed mark on another PC.
  The direct Excel writer resolves inherited number formats with the same lookup as the preview. It writes dates as
  serials in calendar date formats using the workbook's date system. The 1900 system skips serial 60 between
  February 28 and March 1. The writer verifies decoded cell values and hashes the unchanged package parts.
  Text escapes are shared with the comment reader (`cellText.ts`). Other spreadsheet formats keep LibreOffice's
  CSV read-back and refuse a write if its text differs. A .csv log is never written: `saveCsvAsWorkbook`
  (`src/backend/qaLogs.ts`) makes the update on the CSV's cells in memory, writes them with the Excel export, checks
  the workbook against the CSV with the same read-back, and publishes it as `<name>.xlsx` (`createLog`). An .xls or
  .xlsb log goes the same way in `saveLegacyAsWorkbook`: LibreOffice re-exports the whole workbook as .xlsx
  (`previewWorkbook`), the direct Excel writer makes the update on it (so a formula cell is never written), and the
  same read-back compares cell text only. The save
  result names the file, and `finishLogWrite` relinks the deal's log with `MoveQaLogFile` before recording the update.
  Excel exports use LibreOffice for the layout, then restore
  cell text the OpenDocument intermediate could not represent.
- **Q&A import** reads a typed path and uses `src/app/transfer.ts` to read and propose the worksheet layout. The
  model sees every row, column and cell of each sheet. A column headed only "Date" is placed by no rule: the model
  names it the date received or the date responded from the sheet's contents (`settleDateColumns`), a `mapping` choice
  overrides it, and the app's own export names its response date column "Date responded". When the model cannot place
  the column, the import goes on without it and the preview's unread list carries the service's own error, which also
  goes to the failure log.
  `PreviewQaImport` pages the import plan without writing and returns an identity for its prepared rows and choices.
  `ApplyQaImport` confirms the plan before dispatching `ImportQuestions`. Conflicted rows wait while the rest import.
  New question numbers follow the highest number among live questions and all Deleted versions in the deal.
  An Answered cell without a response is reported as unread and leaves the question's status alone.
  The import files displaced nonblank responses under Deleted in the same transaction, except for spacing-only
  differences. The `import questions` receipt returns the handle that `undo imports` checks against the last import.
  A successful apply clears the paged preview. An explicitly restored response stands beside the file's response
  for a person to choose, and Undo leaves that question alone.
- **A list in the master checklist** is imported one at a time with `import items --preview`, from a paste or a
  path. The model reads text whole in one call (in halves through `parts.ts` when the service refuses it as too long
  or cuts the reply off). The thorough model rereads unplaced lines, and the app accounts for each line
  (`src/app/listRead.ts`, `src/domain/listRead.ts`). A worksheet can be read with an explicit sheet, heading
  row, and column mapping. Manual mapping prepares the selected columns in code without a model read.
  Without explicit worksheet options, `import items` recognizes the exact headings written by `export items`.
  It reads request and group cells as written without a model, counts padding as skipped without listing it
  as omitted, and keeps the saved earlier wording for requests that still match exactly.
  `ReadChecklistImport` captures the source and its model classifications. `ReviewChecklistImport` replays
  that reading with the chosen omissions or mapped columns and checks for repeats and rewordings. The model can
  propose a split during review, and apply expands a split taken with `--use-reword` into its parts. The same
  review, on every import path, asks the fast model which workstream each item belongs to (`matchWorkstreams`,
  `src/backend/workstreamMatchAi.ts`, `src/app/checklistWorkstreams.ts`); the preview shows each item's workstream.
  Apply uses the same reviewed rows through `--preview-handle`. A typed rejection for a choice outside the held
  preview gives the valid position range and explains when suggested wording can be used. Other refusals keep their
  own diagnostics. The list and each affected deal have separate operations.
  `undo imports --checklist` takes back the list and unchanged deal operations using the returned handle.
- **An issues list** is read through `src/app/issuesList.ts`. The import joins points from all workbook ranges
  before sorting by workstream and checking for matches (`issuesList` in `src/backend/ai.ts`). The reply handlers in
  `src/backend/issuesListReplies.ts` use the shared retry budget without a separate repair request. A cutoff fails
  the import. Sorting can keep entries before the last and ask about the rest. The sort (`src/backend/issuesListSorter.ts`)
  shows every point and finding in full: a call holds a part's own points and one share of the findings and earlier
  points, shares are cut by estimated size so no item is split, and a point keeps the first match any share names.
  Each reply row also carries a short title the model writes for the finding the point makes; a row without one is
  asked again like a point left out. The finding's body is the point's exact words. A
  call the service refuses as too long is asked again with a smaller share, then fewer points.
  `import issues --preview` pages the points and destinations without writing deal records or attaching the file.
  Applying previewed points attaches the exact bytes the preview read without another model call and clears the
  paged preview after success.
  Apply uses the join rules in `src/app/issuesListJoins.ts` and refuses if its destinations changed while queued.
  Points on findings in two versions wait. Apply returns an Undo handle for a write.
  `remove issues <list>` takes the list number from `findings` or the preview and asks for confirmation.
- **A reviewed checklist import** uses a host-held preview handle. Other file previews use staged bytes and report
  proposed writes before approval. They do not save unsubmitted form data.
- **The deal memo** (`src/app/memo.ts`, `src/backend/memoStages.ts`) asks the model for ratings, risk groups, key
  risk write-ups, and a summary. `memoReplies.ts` validates reply shapes after `lenient.ts` reads the JSON. Rejected
  rows go to the failure log and valid siblings still count. Ratings, groups, fitted write-ups and the summary
  are reused from the shared check log while their inputs are unchanged. Superseded entries stay in the log.
  Grouping and the deal brief use the model limits and `inParts` for large deals, then combine the parts.
  A grouping with rejected rows or unplaced findings is used for this memo only. A write-up that falls back to the
  findings' own words is not stored and is asked for again on every press.
  The shared work claim reads existing claims and appends its own in separate operations. It cannot exclude two
  simultaneous presses, so the memo does not use it. Both PCs may run uncached stages before either has saved them.
  `src/domain/memo.ts` assembles the records and `src/domain/memoDoc.ts` lays them out for LibreOffice.
  The memo refuses to write either file if a character cannot be represented, and reports the character and where it occurs.

## Conversations

A conversation belongs to one person and follows them between PCs. `src/backend/conversationLog.ts` commits one
sealed save on the originating PC, then places the same bytes in the Punchlist folder. Unconfirmed delivery stays
Pending, and keeps the exact local save for retry. Replay orders events by counter and keeps all visible siblings.
A correction supersedes only the verified event named by its ID and sealed digest. History shows that link and
can restore a selected version by publishing a new one.
Each suggestion line records a proposal, a dismissal, or a model verdict for an exact answer version and question
ID. The log combines facts for each pair. Any dismissal puts the suggestion away. A proposal keeps the newest verdict that
matches its wording. `ReadSuggestions` (`suggestions`) and `Chats` return the same kept entries with any live
check state. Recovery reads conversation history before making a copy of a deleted deal and keeps suggestion facts
under the copied question IDs.
A suggestion retry saves the same fact to the conversation log. A saved model thread records the documents
it opened, using an empty list if it opened none.

The host catalog registers `Chat` (`ask`) and `Chats` (`chats`). `Chat` saves the question and pending reply
together before the worker runs and waits by default. Answers for one chat run in order. A completion links to the
exact pending version and saves under its original account even after an account change. Taken questions and
suggestion inputs are frozen with the completion. A follow-up runs only with exact commitment proof and a new
exclusive claim. Before reserving, dispatch checks that the run is current, the signed-in account owns the
follow-up, and the deal records are loaded. Only the saving install runs the effects. A typed refusal from the
frozen suggestion call or before its first proposal write, or from taken-import queue admission, leaves an
exact private release receipt. The next resume uses the same frozen input and a new deterministic claim
generation, leaving earlier claims intact. Boot, sign-in, and a new ask can resume released effects. A poll
reacts to changes in conversation history or delivery and only dispatches effects without a prior release.
An uncertain dispatch is held without replay. Notices show each effect's release or hold cause, including a
failed claim read-back in the running process. A waiting `ask` returns its own completion and waits for its own
ready follow-ups. Stop targets the local run even if a peer has superseded its pending message.
Once a pending event commits, its turn saves a terminal replacement even if it loses model admission.
A stopped, superseded, or no-longer-owned turn that has not started is saved as failed without calling the model
or replacing a peer version.

The saved reply names its model tier even on failure so a retry asks the same model. A pending reply shows live
research and carries `waitingForSignIn` while signed out. Host activity records `suggestionChecks` by conversation,
answer version, and question. A check shows `asking` until it ends, or `failed` until retried. Its verdict lives in the
log.

`Chats` pages saved chats with `limits.searchPage` and reads the full transcript by key or per-scope number. `Chat`
writes (a message, `stop`, `retry`) name their chat by key only, because a number can point at another chat after
chats sync from another PC. A finding or question has one unnumbered chat. On a finding chat, sent attachments carry
`canAddToSources`, which is false if the finding is gone or already has the file. The private `Ask` action only calls
the model for the worker. Files reach `Chat` through `AttachChatFile`, one call per file (#1739).

Once an answer on a deal's or a finding's conversation finishes, `suggestQuestion` asks the standard model which open
questions it addresses, showing each question by its permanent id in calls sized to its input limit. When the open
questions take more than one call, they are asked in parts (`inParts`) and every question any part names is kept. A
reply naming an id it was not shown, or no id and not "none", is a failed reply and is asked again (`namesOnlyShown`);
code keeps only ids it offered. Each proposal is saved with the question's text as asked
(`src/app/keepProposal.ts`). The worker saves proposals directly, with the same freshness checks as the
catalog's suggestion actions. Chat results return the conversation, answer and question ids for checking or
dismissing suggestions. Checking keeps the verdict for that wording and dismissing puts it away (#1120).

### Handling a caught error

`src/domain/errors.ts` holds the only ways to handle a caught error. `chained(what, cause)` builds an error that says
what was being done and keeps the caught one as its `cause`. It copies `code`, `status`, `provider`, `model` and
`stopCut`.
`expected(error, ...kinds)` returns for a named code or error class and throws any other error again.
`noted(error, what)` (`src/ports/errorNotes.ts`) records an error ignored on purpose: the runtime installs the failure
log, and with none installed the note goes to stderr. The default `settled` mapper, `failedAs` (including
`failedWith`), `noted`, and the CLI's unexpected-error handler share `errorText` in `src/domain/result.ts`.
It shows each distinct provider/model tag along a cause chain and renders aggregate branches in order, without
following ancestor cycles or showing refused replies. Use `failureText` for a complete Failure diagnostic and
`failureParts` to keep the headline and cause separate, as ordinary CLI output does.
A damaged saved sign-in file is kept privately, and its full original parse error stays in the failure log.

`scripts/grit/keep-the-error.grit` rejects unnamed or unused caught errors and replacement errors without a cause.
A separate production plugin, `scripts/grit/render-the-error.grit`, rejects direct Result message and cause reads
including optional and literal bracket access, nested destructuring, and references to the removed formatters.
It does not infer types or follow aliases. Tests and the Result owner are exempt only from the rendering plugin.
Each remaining raw read has a narrow marker and an exact path, matched source and count in
`scripts/render-error-allowance.json`. The static check verifies that the markers still suppress those reads
without also hiding a catch diagnostic. The manifest starts from the audited pre-change source and only shrinks.
Remove the marker and lower the allowance together when migrating a read.

## The command line

`src/cli/` is a client of the host like any other. `run` (`main.ts`) parses the words and flags (`argv.ts`), resolves
the typed name to a row of the typed-name table (`resolve.ts`), picks the entry the table names for the words and
flags typed (`entryFor`), and builds its input (`input.ts`). Conflicting flags and selectors are refused before
connecting to the host. The `open` row names no catalog entry. The CLI uses
the existing deal lookup and saves the selected deal locally. A deal number from `deals` is the deal's place in an
append-only record of the deals seen on this install (`current.ts`), so a number never names another deal; a deleted
deal's number is refused until `deals` is run. The CLI reuses the requested page from the deal list it reads for
stable numbering. Every scoped request carries the deal explicitly. Results print through `output.ts` as text or the JSON envelope.
The runner holds no business rule.

### Model usage

Each completed model run, including one that ends in failure after making calls, appends one line to
the newest numbered usage file in the PC's local folder. The counts come from the model service, including those for
retries and split calls. A call that no entry wraps as a run is logged as a run of its own kind. The log is not synced.
One control-file switch, `debug.usageLog` (on by default), turns the log on or off. Off, nothing is appended and
`punchlist usage` shows only the lines already there; the in-memory totals still count.
Each call row of a line is written as a list of its eleven counts, without their names. The log is numbered files
(`usage.1.jsonl`, `usage.2.jsonl`, ...) and runs are added to the highest. When a run would take that file past half of
`debug.usageLogBytes` (20 MB by default), or all the files past it, the next number is created exclusively, so
of several processes that decide together exactly one succeeds and the others add to its file. Once the run is in the
new file, every file but the previous one is deleted (the previous one too if it and the new run together pass
the cap), so a run that cannot be added deletes nothing. Nothing is rewritten, so a run another process adds
meanwhile is kept; a process that stops between choosing a file and adding to it while three or more rotations pass
(tens of megabytes of runs) is the one case that can lose its run. Each run is written with a leading newline, so a
torn line left by a stopped process stays a line of its own; blank lines are skipped and a damaged line is numbered among the non-blank lines of its file. A read that finds a listed file deleted lists again.
The oldest runs leave the totals once deleted.

`punchlist usage --format json` returns the full runs and totals by model, call kind and run. Use `--deal` and
`--since` to filter. Without `--deal`, the opened deal does not narrow the log. Damaged lines and unreadable files are
reported separately from the totals. Calls with no token counts are marked `unreported`. If an append fails, the run and
its write error stay in memory until the folder runtime closes.

### Failure log

The local failure log is on by default (`debug.failureLog`) and is listed by `punchlist failures`. It keeps the
service error text passed to it verbatim, one JSON line per failure, in numbered files `failures.<n>.jsonl` in this
PC's local folder, never in preferences.json. The usage log uses the same rotation (`src/backend/numberedLog.ts`).
The files are limited to `debug.failureLogBytes` of UTF-8 (20 MB by default): a line that would take the newest file
past half of that, or all of them past it, starts a new file and deletes the oldest. An oversized entry's error text
is shortened at a code-point boundary. A damaged line is listed as it is, never dropped. A file that cannot be read
is named in the list, and the other files are still listed.

A model reply the app refuses (it names an id it was not given, cannot be read as JSON, or is empty) is kept as its own
line for every try, with the reason, the provider and model id, and the refused reply in a `reply` field beside the
cause. A line that cannot fit shortens its `reply` before its cause. The reply is never part of the error text, so it
never reaches a check result or the retry prompt.

### File fingerprint cache

The file fingerprint cache (`hashes.json`: a table of folders, and one entry per file pointing at its folder with
the file name, size, modification time, change time, inode and a base64url hash) is capped by
`limits.fingerprintBytes` (100 MB by default). Over it, the oldest-learned fingerprints are left out when it is
written, and their files are read and hashed again, and their folders indexed again, when next needed.

## Tests

| Folder | What it covers |
| --- | --- |
| `tests/domain`, `tests/app`, `tests/adapters` | Pure rules, command plans, the Store and repository contract |
| `tests/backend` | Document processing, services, and storage on real temporary folders across simulated PCs |
| `tests/host`, `tests/cli` | Local socket ownership, dispatch and approval, file grants, setup, and the built program |
| `tests/e2e` | Assembled backend workflows, normally with stand-in model services |

OneDrive itself and real provider accounts are not exercised by the ordinary test suite.

## Known limits

- There is no migration code. A record that needs a newer schema is read-only.
- A damaged line holds dependent changes back. Status reports the affected deal.
