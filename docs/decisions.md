# Decisions

This file lists the product decisions and standing rules in force. Each entry is one or two lines and cites the issue or pull request that holds its background; an entry that cites neither predates this file. [architecture.md](architecture.md) describes how the app does each thing, [design.md](design.md) describes command syntax and output, and the code and tests are the detailed specification.

To change a decision, replace its line; don't add history. See "Documentation and decisions" in [CLAUDE.md](../CLAUDE.md).

Many entries refer to the control file, `src/control.ts`, where a deployment sets the app's name, model service, and settings.

## Command-line interface

- Decision: Commands given conflicting flags or selectors refuse with an error that names them, and nothing runs
  (#2308).
- Decision: JSON output of each retryable operation says whether it failed or was interrupted, with its error
  text (#2310).

- Decision: the old GUI is removed; the CLI is the app. (#1735)
- Command text uses en-US. Screens show the configured service name and model-content label. CLI output, errors and
  logs keep the provider name and model id.

## Deals and search

- Search is the `SearchAllDeals` and `SearchDeal` commands. They use the typed phrase rule below (#1889).
  Hits come grouped as Deals, Findings, Checklist Items, Questions, and Documents, a page of 50 at a time.
  A document hit says whether the document is loaded (#2).
- Findings are grouped by workstream (A to Z, no workstream last), with open findings marked
  "May be out of date" first in each group. `deleted` lists deleted records.
- "Project " is added in front of a deal name that lacks it. A name that starts with that word in any capitalization,
  followed by anything other than a letter, accent, or digit, has the word rewritten as "Project" and the rest kept as
  typed; misspellings are not corrected. A deal's name keeps its spaces as typed; only the spaces at its ends go.
- Typed deal references use the app's name rule, including inner spaces, after applying the "Project " prefix (#1889).
- The chat's deal pointer (#1054) and renames compare the exact deal name.
- Deleting a deal asks for its name typed exactly, including every character, capital, accent and space.
- The app's name rule (#262) trims edge spaces, ignores capitals and accents, and keeps inner spaces and punctuation
  as written. It compares Greek sigma consistently across letter forms and removes Latin and Greek accents and
  Cyrillic stress without compatibility folding (#1889).
- Checklist items match by the same name rule: a wording's item id and its duplicates are found by trimmed text with
  capitals and accents ignored, and inner spaces, punctuation, a final period and invisible characters as written (#262,
  #1889).
- Two deals are twins when their names match under that rule. A new deal is a duplicate by name and counterparty
  when both its name and its non-blank counterparty match the corresponding fields of an existing deal under that rule.
- Labels distinguish same-name deals by counterparty, then by creation date, when listing matches (#27).
- `CreateDeal` requires a name and accepts a counterparty, structure, sector, technology, and folder paths.
  The typed name is `add deals` (#1739).
- `CreateDeal` asks for approval when the supplied folders hold a team deal's room, or when the name and
  non-blank counterparty both match an existing deal under the app's name rule (#262, #1739).
  That confirmation's `impact.twin` shows the likely duplicate's counterparty, structure, sector, technology and
  creation timestamp as stored beside the new deal's counterparty, structure, sector and technology, and how many
  documents are the same: `documentsMatched` of the existing deal's `documentsInExistingRoom` found among the new
  folders' `documentsInNewFolders` files (all null when no folders were compared). A partial overlap fills in this
  count for a deal that is already a likely duplicate; it never makes one. The terminal prints these as labelled lines
  (#1739).
- A duplicate data room pairs each data-room document with a distinct file by case-insensitive name and exact size.
  The smallest matched file must match by content. Documents kept only as in-app attachments are excluded
  (#1018, #2264).
- `deleted` lists findings and questions with their deletion details and restorable versions. A deleted question
  number is never reused. `remove issues` names the findings and marks it removes and refuses if they changed
  after approval (#340, #410).
- Unseen changes that another PC made to a deal deleted elsewhere are kept on that PC as "Project X (recovered)",
  with a durable notice that says who deleted the original; keeping or deleting the copy is that person's call.
  Details still open are in GitHub Issues.
- A record changed on two PCs, or deleted on one and changed on another, takes no edits until someone chooses a
  version and confirms. It never blocks unrelated records.
- A finding put back from Deleted on two PCs from the same deletion, then changed or deleted on one, stays as that PC has it, with nothing to choose (#401).
- A question's draft never conflicts with a person's change on another PC; both are kept. Two crossing drafts, or a delete alongside a draft, still require a choice.
- Use "counterparty", "finding", "Changed elsewhere", "Q&A", "Q&A log", "data room", and "folders"
  consistently. "Remove" takes something off a list and "delete" deletes a record.

## Q&A

- Every question follows one path: answer it from what the firm already has, then send what can't be resolved to the counterparty. A question created in the app is submitted by the firm.
- Changes taken from the Q&A log keep the old value and appear under Changed. `mark questions <numbers> --seen`
  clears the mark on this PC until a later update, which is told apart by its operation ID, never by its time (#1739).
- `check answers` reports whether an answer addresses the question, with a reason.
- `use drafts` marks a question Answered, or leaves it Closed. Closing the question never discards its draft.
- A draft that can't be saved is retried `limits.replyTries` times (default 5) with backoff
  (`timings.replyRetryFirst`, doubling up to `timings.replyRetryMax`), then is marked failed, with its text kept for
  `retry` (#22).
- `draft questions` requests a draft. `draft all` drafts only questions with no response. Replacing a response
  with a draft requires approval and supports Undo. An accepted draft records the firm as responder.
- Decision: A redraft keeps the previous ready draft beside the new one.
- A draft that finds nothing leaves the answer blank; "no answer" is never written into the Q&A log or an export.
- Draft all asks a question again whose last draft found nothing, so new documents reopen every no-answer question.
- The `draft all` preview lists the questions it will draft and, in `impact`, counts the open questions and names by id
  those it leaves out: no wording, a response, or a ready draft (#295).
- `gaps` returns each gap's checklist item id with its text, so a gap can be opened with `items` (#393).
- A failure keeps its reason: a failed draft stores why it failed (with what the service itself said) and every draft
  command and Draft all entry shows it.
- Decision: No error is thrown away. Only UI screens, never the CLI, may show a tidier, simpler message in its place.
- Decision: A caught error is wrapped only with `chained`, which keeps it as the `cause`; it is ignored only through
  `expected` (the one named code or class) or `noted` (records the full tagged diagnostic, including aggregate
  members, #2039). A lint rule fails the build on a catch that names no error, never uses it, or throws a new error
  without it, in `src`, `tests` and `scripts`.
- Decision: `debug.failureLog` is on by default and keeps reported service error text verbatim on this PC for
  `punchlist failures`. The log drops the oldest entries first at `debug.failureLogBytes` (20 MB of UTF-8 by default,
  the same byte limit as the usage log) and shortens error text at code-point boundaries if one entry cannot fit.
- Decision: A model reply the app refuses keeps, for every try, its reason, the provider and model id, and the refused
  reply in the failure log. The reply, and the ids it named, stay out of the error text.
- Decision: The failure log is kept in its own log file, not in preferences.json. It uses numbered files in this PC's
  local folder, rotated like the usage log.
- A used draft, or a response taken from a conversation, keeps its label and sources only until a person changes its words.
- Drafting quotes a response already given to the same question, with credit and its exact plain words and spacing,
  then adds what the documents say. When a response is drafted, a model searches the Q&A log among questions marked Answered or
  Closed that have a response (#1571). Before writing a new gap question, the model instead searches
  every question in the log that is not already linked to an item or finding or in two versions, whatever its
  status or response (#1961). The model sees questions by
  permanent ids, never their numbers, so a calendar quarter such as Q3 2027 stays in a draft, and a sentence naming
  an earlier response's id is dropped with the source only it cited (#286, #1105).
- A typed response, or one taken from a conversation, doesn't change the status; a person marks the question Answered.
- Clearing a response supports Undo.
- A response on a question linked to a finding marks that finding; a response on an unlinked question is checked once against the open findings.
- `import questions -f <path>` finds the table and columns in code and asks the model only when it cannot find a
  question column. `--preview` pages the outcomes without writing. Conflicted rows wait while the rest import (#1739).
- Worksheets are selected by their written tab name, ignoring case only. An explicit missing tab is refused,
  and import discovers a table only when no tab is selected (#1889).
- Q&A and checklist imports keep an unused heading row as typed and mark it “Not used” (#380).
- `undo imports` takes back this PC’s last Q&A import after confirmation. It refuses a handle that no longer names
  the last import and lists questions it leaves alone because they changed since (#1739).
- A responder column is read as the response's author.
- On import, real date cells are read as dates and plain numbers are not. An ambiguous date is settled by the row's other date, its neighbors, and the rule that no date is in the future; otherwise it is left blank and listed.
- Q&A import keeps non-blank Number, Priority, Status, Received, and Responded cells verbatim. It keeps a sender cell
  when it names no one and differs from the question's sender (#1779).
- The CLI preview lists changes to retained cells apart from its field changes. It quotes headings and values if the
  plain summaries match (#1779).
- Export and Q&A log updates use the question's own fields (#1779).
- A later import replaces a retained mapped cell with its new text and leaves it alone when blank or unmapped.
  It clears a retained sender cell when the incoming value names someone or matches the stored sender (#1779).
- Q&A import keeps non-blank unmapped cells with their headings verbatim, in file order. A row with such cells
  replaces the retained columns, even if only their order changes. A row with none leaves them alone (#1779).
- Apply reports skipped rows with their line numbers, non-blank cells and reason even when no operation is recorded.
  A recorded operation keeps those rows. A heading-less cell keeps an empty heading in the retained row and uses
  its one-based column position in the unread entries (#1779).
- Number, Priority, Status, Received, Responded, and Response origin cells that repeat the question's export values
  never count as changes on their own. Replacing a different retained value with an export value counts as a change.
  The import keeps them when it creates, restores, or otherwise changes the question (#1779).
- Marking imported questions that have a response as Answered is optional and off by default.
- Q&A import, its preview, and Q&A log updates find each row’s question by number, exact text and matching sender,
  then by exact text and matching sender (Submitted by, under the name rule below). A blank sender matches any sender,
  the same sender first. A matched deleted question is restored. A log update also checks the last sender it wrote.
  Counts and field changes come from the import plan
  (#1080). For unmatched rows, the preview can suggest a question with the same words after setting aside capitals,
  spacing and punctuation. Suggestions apply only when accepted. An unmatched row becomes a new question.
- New imported questions take the next main-log numbers in file order, after every live and deleted number (#1770).
- A row's number is preferred, as in an XLOOKUP, and rows the number does not settle match in file order. A lender
  file's own numbers can differ from the log's, so a row with a number matches the question of the same words and sender that holds it (#1770).
- A question number is read one way, by the import and by log updates: digits with an optional prefix and a closing
  dot or parenthesis, such as 4, Q4, #004, A-4 and 4. (#1770).
- `import questions -f <path>` updates matches and adds new questions in one approved import with one Undo. The
  paged `--preview` reports outcomes, changes, suggestions and skipped rows without writing. A row that would
  edit a conflicted question or linked finding waits for resolution without blocking other rows (#1739).
- The same list imported on two PCs makes one set of questions, with IDs derived from the deal, number, the party
  name comparison key and wording (#262, #1889).
- Two questions with the same number are both kept and marked; a person renumbers one. Undo, Restore, and a kept
  version's Restore bring a deleted question back under its own number, even when another question holds it (#13, #116).
- Export has no finding or link columns and always carries every column of the log.
- A text value can hold up to 32,767 characters, the Excel cell limit. Model-written text is asked to stay
  within `limits.textShare` of that limit (90% by default). Longer replies are sent back for shortening, never cut.
- No person in the app is named in a prompt, export, spreadsheet, or the memo.
  An accepted AI draft exports in the Q&A log as "AI draft, accepted on" a UTC date, without naming who accepted it.
  Who responded from outside the firm is kept. (#1779)
- A prompt assumes no kind of deal and no role in it: it says "deal", "transaction" and "outside advisor",
  never a sector, a financing form or a worked example from one deal type. The sponsor lookup in key information is a
  recorded input and stays (#2366).
- Each deal has one consolidated Q&A log, in the team's own folder and format; the app keeps no copy and never gates it. One file is one deal's Q&A log: a file another deal already uses as its log can't be imported into a second deal (#38). Where two deals come to share one file (two PCs linked it before syncing), only the deal with the lowest id updates it; an update for another deal is refused and asks for a different file (#742).
- `log --adopt` links a writable spreadsheet (.xlsx, .xlsm, .xls, .xlsb, .ods or .csv) by path. `log --folder` creates the first log in the typed
  folder or records a move of the linked log (#1739).
- Updates add no columns and never write to a formula cell. To reply to one party, pass `from` to `ExportQuestions`.
- A linked Q&A log follows the exact selected headings when columns move. A selected unnamed column needs a heading
  and a reviewed mapping before a log update writes to the file. An update also asks for review if a saved
  heading is missing or a moved heading cannot be identified. Retained cells in unnamed columns stay in the archive (#282).
- A Q&A log update archives the file it replaces in the log folder's `01. Archive` subfolder,
  creating it if needed (#282).
- A Q&A log update first archives the file it replaces and never deletes anything else.
- A Q&A log update first archives the file it replaces and preserves its original at a recoverable name until the
  archive is verified and publication is attempted. A successful save moves only its own verified redundant aside
  into Moved workbooks, preserving open handles. Dated copies and failed partial copies are retained.
  On a share without hard links, an interrupted publish can leave a partial workbook at the live name. The complete
  staged copy is kept and named in the error. Receipt recovery never moves an occupied live name (#278).
  Only the publisher retires its settled metadata and confirmed redundant stage. An unconfirmed stage stays until
  someone verifies another complete copy and removes it. Settlement never deletes the only complete copy.
  Decision: A save holds LibreOffice's lock only while it writes (staging, move, archive and publish, or for a CSV,
  XLS or XLSB log the new workbook beside it), never while it prepares or checks the edit: the native lock
  `.~lock.<file>#` for every format, named beside the real file when the log is a symlink, plus the Office-style
  owner file `~$<file>` for XLSX and ODS (not XLSM, XLS, XLSB or CSV). Both are placed without replacing anything,
  and every format probes both. On Windows each is created new with delete-on-close (`_O_TEMPORARY`) and held open
  until release, which closes it so the OS removes it. One test decides from what a lock file says whether it is
  ours, on every path: a native lock when its user name, host and profile URL are all present and equal ours (the
  time is not compared; the profile URL is the file URL of the app's real local folder, case-folded on Windows); an
  owner file of an XLSX or ODS log when the name inside is our system user name, as LibreOffice removes it by name
  alone. Anything else
  is busy and never touched, and an empty or unreadable lock stays busy, as LibreOffice's check from a process that
  holds no lock treats it. An owner file `~$<file>` that is not ours makes the acquire busy even beside our own
  native lock (stricter than LibreOffice, which keeps its own native lock and ignores a foreign `~$` file when it
  takes the lock). A lock file that would not read back as ours (an empty user or host name, or a profile URL
  longer than a lock file is read) is never written: the save fails and creates nothing. A save adopts a leftover lock
  file of ours, a lone owner file included, and releases the
  files it created or adopted: each is read and removed only when it is ours, native lock first (on Windows one it
  created is closed after that read, never unlinked by name), and like LibreOffice's removal this is not atomic.
  Before the live workbook moves, a save also stops as busy when one of its own lock files is gone or no longer
  ours (stricter than LibreOffice, which does not re-read its own lock).
  On Windows the OS also removes both lock files when the app dies, for every format. That goes beyond Excel,
  whose own `~$` file is documented to survive a crash, and while a save writes, LibreOffice may open the log
  read-only without our name, as it reads its native lock without delete sharing. On a network share the release of a
  crashed PC's files depends on the server dropping that PC's session, and its timing is not measured. A released file
  that an antivirus scanner or indexer still has
  open stays briefly pending deletion: a save that meets it is busy and retries. A lock file rewritten in place
  while we hold it is removed with ours at release. On Windows a rename over a held lock file is refused unless the
  renaming program uses POSIX rename semantics, in which case the close leaves the new file (not tested). On Linux a
  hard crash leaves the
  lock files until the next save or restore of that log adopts and releases them, as LibreOffice does.
  Before it writes, a save, and the update of an XLS or XLSB log, opens the workbook for writing and closes it at
  once, as a second Excel is refused: only a sharing violation (EBUSY) is busy, named only by a lock file, and
  any other refusal (a read-only attribute) lets the save go on. A move of the live workbook refused with EBUSY over
  unchanged bytes is busy too. Read, refresh and status never open it so. The app holds no share lock on the
  workbook as Excel does: Node opens files sharing read, write and delete, and the save renames the workbook.
  Known limits: two PCs with the same user, host name and local folder path adopt each other's lock, and a leftover
  written before a change of host name or profile stays busy until it is removed. Off Windows, an empty native lock
  of ours, left by a crash while it is written on a share that cannot hard-link, is busy on every PC, with no name,
  until it is removed. A new log made by the app, and the new `.xlsx` that a save
  of a CSV, XLS or XLSB log writes beside it, get no lock of their own: each is written at a free name only. Read,
  refresh and status hold no lock, except that a restore of a missing live workbook holds it while it
  writes; a busy lock skips that restore. A busy log is retried every `timings.logRetryEvery` (default 30 seconds),
  up to `limits.logRetries` times (default 40) without clearing a foreign lock. A retry reports who has it open only
  when the lock file does.
  One host per install profile holds the exclusive endpoint, so no other process of this install holds a live lock. A
  lock is a marker file: editors that read it show who has the log, but this app cannot make another program refuse to
  edit, and it does not hide the lock file (#2451).
- The Office owner file `~$<file>` names its owner by LibreOffice's layout: byte 0 and a UTF-16 length, each 1 to 52
  (read independently), and a UTF-16 name at byte 57 (length at 55) for Excel or byte 56 (length at 54) for Word,
  told apart by a space at byte 54 with data before it. A LibreOffice lock names its display name, else its user
  name. A name shows verbatim unless it has control or direction characters or broken Unicode; any other lock is in
  use, unnamed (#2450).
- The linked Q&A log is polled and app edits settle on the `timings.logRetryEvery` interval (30 seconds by default).
  Updates are automatic and a no-op preserves Changed marks. A workbook edit blocked by a two-PC conflict is
  retried on the next poll after that conflict is resolved (#1739). An update that sees retained edits schedules one
  follow-up, even if the workbook is unchanged, after any young retained edit is eligible. `log` shows the last
  update and waiting state.
  `log --retry` retries a busy log immediately (#1739).
- An edit made in the log wins over the app's value, exactly as written. Party names and workstreams use the name
  rule (#262). Every other cell is compared character for character as the file holds it, so a "?" stays a "?".
  Decision: Excel writes carriage returns and XML-incompatible cell characters as `_xHHHH_` escapes and checks the
  written cells exactly. Other log formats refuse a write that loses a character, naming it and its cell (#1149, #1151, #1152).
  Matching a row to a question only picks its row and never changes text. When both changed,
  the log’s value wins and the displaced app value is recoverable from Deleted or by Undo (#1739).
- A Q&A log cell is written exactly as given, in every format (#1107).
- Decision: When the app saves to a CSV file, it converts it to xlsx instead of saving back as CSV. An update to a
  .csv Q&A log is made on the CSV's cells in memory and saved as a new `<name>.xlsx` beside it (the first free name);
  the CSV is left as it is, is named as the update's archive copy, and the deal's log is the workbook from then on.
  The workbook is read back and must hold the CSV's cells with the update made and nothing else, else nothing is
  saved. An update with nothing to write converts nothing. Reading a CSV is unchanged.
- Decision: An .xls or .xlsb Q&A log is converted to xlsx the same way: an update saves a new `<name>.xlsx` beside it
  (the first free name), made by re-exporting the whole workbook and editing the .xlsx directly, so a formula cell is
  never written. The original is left as it is, is the update's archive copy, and the workbook is the deal's log from
  then on. The read-back compares cell text only, not comments or formatting.
- Decision: In a CSV file a quote opens a quoted cell only at the start of the cell, or as the second quote of a doubled
  one. Anywhere else it is cell text, as in 12" pipe. The reader follows this one rule.
- Decision: Excel exports preserve carriage returns and XML-incompatible cell text. An unrepresentable sheet name is
  refused, and the memo refuses unrepresentable text with the character and its location (#1153).
- An edit saved to the log just before an update moved the log is merged in. An edit whose row is unclear stays
  pending without blocking other updates. `place edits` requires the file names and hashes shown by `log` (#1739).

## Findings

- Error, refusal and conflict messages and error logs keep full detail, naming a record with its id next to its
  title, for findings and checklist items alike; what a person sees on screen is a sanitized message with no ids.
  Leaving ids off the screen is a display choice only: ids stay in all data, CLI output and logs.
- An open finding that the documents may have overtaken is marked "May be out of date",
  with its reason and `refresh findings` updates it from the documents.
- The app may update its own AI-written content when documents change, and `undo` restores the earlier text.
  A person decides changes to their own edits or reviews,
  except the deal memory, which the key-information lookup and the working agents may change and `undo` restores.
- The app closes a gap or a finding itself when an answer settles it, shows what settled it, and the person can
  undo it (#2).
- Attaching a document to a finding already marked "May be out of date" for another reason than a response keeps that reason (#327).
- An update that replaces the finding's words clears Reviewed and keeps the earlier text as its previous version,
  which History returns.
- New documents, `check`, and a finding chat can trigger a review of prior conclusions.
- A closed finding that new documents call into question is marked and can be reopened with `reopen findings`. There
  is no Keep closed and no bulk action.
- The first pass (a deal's first check against the checklist) raises a finding on one citation that opens; an item raises at most one finding.
- A check matches a problem to a finding by its checklist item, never by its title; a reworded item is a new item.
- Every issue that an outside advisor raises in a report in the data room is a finding, whether or not a checklist item covers it. An information memorandum is not swept for issues, a note on the limits of the advisor's own work is not an issue, and neither is a term the advisor only records with no problem, risk or action attached.
- A finding that a checklist item's check raises on an issue an open advisor-report finding already covers is that finding: the item takes it (the finding names the item and gains the check's sources) and no second finding is written. The model proposes the finding by its id among those shown and code checks the id, as for an issues list. Several items on one issue name the same finding; the first records its item on it, and each adds its sources.
- An outside advisor's report is vetted work and one of the first places to look for an issue or a question, in checks, rechecks, chat, Q&A drafts, and the memo. It is a basis for the app's own work, neither settled nor weighed above the documents themselves. Where the documents it covers are in the data room, it is checked against them; a document an advisor reviewed that is not in the data room is not a gap in a check, chat, draft or memo.
- Decision: A document an outside advisor's report relied on that is not in the data room is raised once, by the advisor sweep, as a finding whose words say it rests on that advisor's report, that the document is not in the data room, and that it may not apply. A person closes it as covered by the report or asks for the document with a question.
- An open finding's words are shown to the advisor sweep with its title, so an issue it already covers is not raised a second time.
- Title, workstream, and detail stay editable; a finding has no next step. The fast model fills in the
  workstream from the firm's list only, or leaves it blank.
- The workstreams are Technical, Legal, Commercial, Financial, Structure, Insurance, Tax, Regulatory & Permits, Real Estate, HR & Benefits, IT & Cyber, Antitrust & FDI, Compliance, Environmental & Social, and Other, the catch-all for a checklist item that fits none of the others. A firm can set its own in `firm.workstreams`, and a record keeps a workstream that was taken off the list.
- Decision: workstreams come from the checklist: a gap's or blank finding's workstream is the firm-list workstream
  whose name matches its item's subsection, else section, else the workstream the checklist import matched to the
  item, else blank, and never overrides a person's value.
- `import issues` imports a file (PDF, Word, or email) or supplied text into Findings. `--preview` pages every point
  and its destination without attaching the source. A point joins a finding it repeats or becomes its own finding.
  Points on findings in two versions wait while the rest import (#1229, #1739).
- `remove issues <list>` uses the list number shown in Findings or the import preview and asks before removing the
  list (#410, #1739).
- A finding read returns the checklist item that raised it and questions about the finding or item. `add questions`
  links to both while the finding is open and its item is on (#2). It uses the finding's workstream, or the
  item's workstream (heading match, else the import's match) when the model left the workstream blank (#1960).
- A file attached on a finding goes with the next message only.
- Decision: A sent file offers **Add to Sources** only in a live finding's chat while it is not among its sources
  (#1739).
- Findings retain their sources with the cited document, location and quote.

## Checklist

- Deal status and checklist standing count turned-off and not-yet-checked items through one selector (#830).
- An abandoned first pass over fewer documents than the deal now holds is finished like any left round,
  not started afresh.
- The master checklist has four layers: general, structure, sector, and technology. There is always a general list.
- The app ships default checklists (#1754); decided, not built yet (#3).
- Decision: `import items --preview` returns a paged review. Apply with `--preview-handle` and no second confirmation.
  Only a successful apply consumes the handle. The apply does not keep an unfinished review (#1739).
- Decision: `undo imports --checklist` uses the one handle the checklist apply returns for the list and every
  deal. It refuses if the list changed and names any deal operations left alone (#1739).
- A deal has no "Add an item": the checklist stays based on the master checklist.
- Decision: `import items` takes pasted text, a Word, RTF, OpenDocument text (`.odt`), or plain text file,
  or the exported Excel template (#1393, #118, #1739, #1896).
  The model reads every line unless the preview recognizes the template without worksheet options or the caller
  maps the columns. Omitted lines from a model read are listed for `--bring-in`,
  numbered as the worksheet's own rows for a worksheet (#1739).
  A line is read in exactly as written, its bullet or number included. The app keeps every item's wording
  as written at intake and stores every line the model reads with its edge spaces and tabs. Here accuracy comes
  before cost: the standard model reads the whole list in one call and names each line's kind by a handle that no line's
  own text can be taken for, and for a table the columns that hold the item, section and subsection, and the headings
  of section and subsection rows, and the thorough model retries lines it couldn't place, by the first reading's
  columns. Only a line the app built from cells (a table's rows, a paste's tab-separated lines) is read as a row of
  cells; intake leaves any other line whole and unaltered, even where it holds " | " or a backslash. A list
  the service refuses as too long, or answers with a reply cut off, is read in halves, down to one line (#1227).
- Decision: Checklist review can propose ordered parts for independent conditions joined by “and”.
  A person takes a proposed split with `--use-reword`. Each applied part keeps the original row's wording as `was`.
- Decision: `export items` writes the designated Excel template with five blank rows after each named section.
  `import items` reads the template without a model (#1895, #1896).
- A spreadsheet row brought in keeps every cell, separated by tabs, as a spreadsheet copies a row (#1061).
- Findings is the worklist and the Checklist is the coverage record; nothing is opened or closed on the Checklist.
- An opened gap says what is needed and which documents were read, naming any that couldn't be read.
- A "Satisfied" result should cite a source that opens. A result the model can't place should be left not settled,
  as should one whose documents have all left the deal. A check's unanswered item is a gap instead (see the check
  loop under AI and models).
- The caller sets whether a check is a quick look, so a full check asks for a citation whatever the tier models are
  (#43).
- Decision: A cited model reply gives each sentence as a JSON unit with its source numbers or `absent: true`.
  Code checks every unit and its sources without splitting prose into sentences (#2246).
- Decision: a malformed sentence unit is a citation problem sent back for correction; the readable reply is kept
  if the correction fails (#2246).
- Decision: rendered citation markers are `[^n]` and `[^absent]` unless followed by `:`. A footnote definition
  such as `[^1]:` is prose and does not count as a citation (#1482, #9).
- Decision: a source number outside the reply’s source list is sent back. A marker in a person's typed text is
  literal, not a source reference (#1482, #2062).
- Decision: Anything sent to a counterparty omits attached citations.
- Decision: Q&A log cells and exports leave out attached citations, retaining literal text. An import compares the
  cell with that plain form (#288, #2062).
- Decision: finding detail stores citations as explicit pieces apart from literal text. A plain replacement carries no
  active citation in that paragraph. Sources stay unchanged, and the old pieces and their source mapping remain in
  history and Undo (#2062).
- Decision: a based change with numeric finding citations requires the observed sources as an exact ordered prefix
  of the current list. It binds citations only to that prefix. A plain-only edit can omit the observation (#2062).
- Decision: memos use footnotes for present sources. If all finding sources are gone, the memo keeps the finding's
  prose without those references (#2062).
- Decision: Q&A drafts and responses store citations as pieces apart from literal text. A new draft quotes earlier
  responses with credit and exact plain words and spacing. Old atoms stay with the original response and its sources.
  A source-free draft only quotes earlier responses (#287, #288, #2062).
- Decision: accepting a sourced draft omits absence atoms from the response only. The prior draft and its exact
  pieces remain available in history and Undo (#2062).
- Word (.docx, .docm, .doc, .rtf) quotes are matched word for word against the file's own text. The converter supplies
  .doc and .rtf text. These formats are confirm-only. A match confirms the quote and a miss leaves it untouched.
  The control-file switch `quotes.wordText` can use the shown page instead. Spreadsheet quotes match against the
  cell (#1743).
- Only the place before a citation note supplies its sheet, cell, or page. A middle dot inside an Excel-quoted
  tab name is part of that name, not a note separator. Outside citation padding is ignored. Without a qualified cell,
  a known tab name takes precedence over an unqualified address such as Q1 (#1889).
- PDF and PowerPoint citations require a quote and an existing page. Their quotes are never matched because both
  use PDF text extraction.
- A blackline reading requires a quote. A missing quote is marked unconfirmed, and a present quote is exempt
  from matching.
- A reply that fails these checks goes through the existing send-back. If it still fails, its text is kept and
  the source is marked unconfirmed.
- A correction keeps each paragraph, including search and folder helper passages, and each item, including written,
  covered, and still-raised report issues, with its placed citations. This includes a draft's own paragraphs and
  checklist items in both check paths. Otherwise the readable reply is kept and its failing sources are flagged (#1743).
- A question can link to a checklist item. `add unresolved` offers one for each gap or open finding that has none.
  `close settled` describes eligible questions and requires approval to close them (#2).
- Checklist gaps show linked Q&A responses. An answer that fully settles a gap records a response citation in
  its resolved mark. The mark shows as `person` and counts for approved `close settled`. `mark items` keeps a
  source or unresolved reason, with Clear and Undo (#2).
- Decision: Each judgment of an answer against a linked checklist item or issue keeps its verdict and the model's
  reason, whatever the verdict, as a notice kept on this PC until closed (#2).
- A resolved mark that cites a response records the response it settled on. If that response is changed or
  withdrawn, the mark stays recorded and shows `response changed since marked` or `source no longer present`, the
  item stands as a gap, `close settled` does not offer its questions, and a new answer is judged again (#2).
- Each list in the master checklist is its own shared record. Bringing a list in adds its items to every deal that uses it and is not marked Closed. A deal's items are append-only; swapping a list asks first when items would be turned off.
- Decision: `--remove` and `--use-reword` take positions from the unexpanded held checklist preview.
  Saved wording for the same list is taken again. Apply refuses if the list or General wording used for a removal
  changed.
  When General has two versions, duplicate checks use only the items both versions hold (#56, #1739).
- Decision: A worksheet preview accepts `--sheet`, `--header-row`, and `--columns`. Repeat checks and wording
  suggestions can be disabled with `--ask-same false` and `--ask-reword false` (#1739).
- Decision: Bringing in a checklist asks the model, in the import review on every path, which workstream each item
  belongs to, and the preview shows it. An item whose subsection, else section, names a workstream exactly, or whose
  wording and headings the list already holds with a workstream, is not asked. An item the model judged and left
  unplaced, or placed off the list, gets Other when the list has it, else stays blank. An item no reply answered
  stays blank and the preview says so. A part that fails is asked again like every model call before it counts;
  the matches of the parts that answered are kept and the items of the part that still failed are listed as missed.
  Importing the same list again keeps a stored match and gives a deal item with
  no workstream the list's, with Undo; it never changes one a deal item has (#1739).
- Decision: A reworded checklist item keeps both wordings, so importing the original wording again matches the
  stored wording and adds no duplicate. Saved rewords and identifiable splits are taken again in saved order
  whatever is chosen now, and removing the source row leaves out all its parts (#1739).
- Decision: A default checklist's sections use the workstream names.
- `add unresolved` keeps a chosen link with its exact question and point, and writes it only if both are unchanged
  at commit (#88).
- Decision: before a gap question is created, the model searches the Q&A questions and checks whether one already asks it.
- Decision: the model errs on the side of caution in that check: it links only a question that clearly asks the same thing, and when in doubt writes the new question.
- `add unresolved` sizes its calls to the model's limits and retries quietly; whatever still fails is offered for Retry.

## Conversations

- Decision: `ask` always saves a chat and replaces the standalone one-shot ask. Deal and Home chats start anew
  unless continued. Numbers follow creation order within that scope and may shift when older chats sync.
  The key is permanent (#1739).
- Decision: `ask --stop` keeps the partial answer and `ask --retry` reuses the failed reply's question.
  `ask` waits for the reply unless told not to (#1739).
- Decision: Every committed pending reply gets a terminal save under its original account. A turn that loses its
  scope or is superseded before starting settles as failed without asking the model or replacing a peer (#2100).
- Decision: A released conversation follow-up retries only on explicit resume. Polling reacts to conversation and
  delivery changes and does not retry released work (#2100).
- Typed searches and list filters match a contiguous phrase from a word start within one field. They ignore capitals
  and accents and count spaces and punctuation within the phrase. “Contrac” finds “contract”, “cat” does not
  find “location”, and “lock up” does not find “lock-up” (#1889).
- The test document rank uses the no-index keyword score on its known paths, with the search filler list removed
  and each matching word counted once (#1218, #1889).
- `chats` lists saved conversations newest activity first (#1739).
- One run of the chat agent in a chat, or of the check agent on a batch of items, takes up to `limits.chatTurns`
  (default 25) turns, and one search run in a chat up to `limits.searchCalls` (default 15) calls. Both are settings in the control
  file (`src/control.ts`). The turn cap and the stop after the same call fails twice are the only stops on a check's calls; its cost per
  deal is not otherwise bounded (#1066).
  `limits.chatTurns` is at least 2, so that a run can use a tool and then answer (#1498).
- The tool loop stops after the same tool call fails twice (#1663).
- Decision: A turn is one model reply, however many tool calls it carries. The turn cap counts replies, and a turn
  has no cap on its calls (#1066).
- Decision: A turn's tool calls all run. Reads, folder reads and added questions run one at a time in call order, the
  others side by side under the shared limit. Results return in call order, and a call's own error is its result
  unless the service is unreachable, a quota is spent, a document cannot be read, a checklist run is refused, the Q&A
  log cannot be read or the person stopped the run, which end the run once the started calls finish.
- Decision: The folder reads of one turn share the room, each sized to an equal part of it (#480).
- Decision: A reply that carries an answer and tool calls runs the calls. The answer is not used, and the model is told
  to answer again once it has the results.
- Conversations are kept per person in the shared folder and follow the person between PCs. In the app, each person sees only their own; the files are readable by anyone with access to the folder, and no encryption is planned.
- Chat replies include their source locations and quotes.
- Chat is an agent with search, read, folder, and brief tools, and in a deal's own conversation an add-questions
  tool. Its answer may offer one action, which the app checks against the deals and conversation before returning
  it. A deal the answer names must be in the person's own list, by its exact name, which no other deal there has
  (#1054). The brief tool catches up on a deal with the deal brief, the AI paragraphs on its open findings, asked
  for two and all kept as written (#1017, #1222). A folder read always covers the whole folder; reading more than
  `limits.folderDocs` documents asks first, and **Stop** answers from what was found.
  Folder results count unavailable files once across batches and fit retry paths alongside compact citations.
  Excerpts use remaining room and keep the selected locations. The same folder and query retry unread files (#480, #1430).
- Questions a person pastes into a deal's conversation are added to its Q&A log by a tool call the AI makes. The AI
  only proposes the texts; code takes a text only if it is exactly in a message the person wrote in that
  conversation, once for each time they wrote it, and adds what it took when the answer is done, as one import
  (matched like the Q&A log import) with one **Undo**. The tool's result tells the AI what was taken, which entries
  were refused, how many already match a question in the log, and what of the paste is not yet in any question; a
  paste larger than one run carries on when the person says to continue. A question added this way has no sender and
  takes the next free number. Adding needs no indexed documents; in a deal with none, the AI is told so and says so
  only if the question needs documents.
- `chats` shows live research steps while a chat answers and saved research with the finished reply (#1498, #1739).
- Decision: A pending reply reads as waiting for sign-in while signed out (#1739).
- Decision: `chats` and `suggestions` read a suggestion check's running or failed state (#1120, #1739).
- Decision: The reasoning effort of each tier's model is a control-file setting (`models.fastEffort`,
  `standardEffort`, `thoroughEffort`). Blank sends no reasoning field and the service's own default applies; no level
  is built in. Tiers that use the same model have the same effort. Direct Claude, Bedrock and Vertex AI send it as
  `output_config.effort` (Bedrock adds the beta opt-in that Opus 4.5 needs). OpenAI-compatible servers, a gateway,
  Azure OpenAI and a ChatGPT account send `reasoning.effort` (`reasoning_effort` on chat completions). North's
  chat request has no effort level; its `thinking` takes a mode and a token budget, which are the control-file
  settings `north.thinking` and `north.thinkingTokenBudget`, blank and 0 by default, sending nothing. A run with an API key from the environment (live tests) sends
  no effort (#2447).
- Decision: Tool calls use the service's own native tool calls first. If a service refuses the calls or their results,
  the app steps down to tool calls written as JSON in the reply, in a new conversation (`models.toolCalls`). A native
  turn with several calls answers each call id with its own result, and a kept conversation carries every call id of
  its last turn. In the reply, several calls are one JSON list, and a reply that puts a call and other JSON loose, or
  a list of two answers, is asked again. A turn that carries tool results and fails for any reason except a gone
  conversation, an input over the limit, a spent quota or a 403 goes on in the reply text. A conversation stays in the
  way of calling tools it began in: the next question after a step down starts a new conversation.
- From the first chat turn, the model uses the conversation to decide whether to search and what terms to use (#1498).
- Chat pages document rankings by `limits.docsPerCall` (#1823).
- Chat returns whole findings and Q&A records, ranked by BM25 and local meaning when available (#1961).
  Pages hold up to `limits.searchPage` records and half the room left after the chat instructions.
  The model can ask for any page (#1102, #1091).
- A question asked across deals reaches only the person's own deals.
- Decision: Chats in every scope can search findings and Q&A before any documents are indexed. (#1554)
- Decision: A chat that runs out of turns without an answer shows its research notes separately and without sources.
  (#473)
- Decision: Chat compacts older research into a model summary before the input limit, keeping the latest result
  and pasted-question results verbatim. Original results stay in the run and can be requested again.
  (#1144, #1540, #1542)
- Decision: A chat's earlier messages are never uploaded as a file. A service that compacts conversations on its
  own side (the Claude API, Bedrock and Claude on Google Cloud, and the Responses API on OpenAI and Azure) is sent them
  as messages, and compacts a long chat itself; it is asked to compact on every request from the first turn, and a model
  on the Claude API is sent the edit only for a model whose model list says it takes it, and on the cloud routes
  a model that does not take it shows its provider's error unchanged. Any other service (gateways to
  open-source servers, chat completions, the ChatGPT account route, North) is
  sent them as text, and a chat that does not fit `limits.compactAt` with the question and instructions is cut to a
  summary of it all made by the fast model, after the person's own most recent messages, as written, up to
  `limits.chatKeepTokens` (as Codex compacts). A summary that cannot be made fails the answer. The summary is
  saved on the answer as a checkpoint and applied to the next question, and a service that compacts itself is also
  sent a summary first when the chat passes `limits.compactShare` of its input limit. The full chat stays
  saved, and the model can always search it, as written, with the `chat` target of the search tool.
- Each PC keeps its own word index of the data room; nothing is added to the shared folder.
- A document's keyword rank comes from its pages, with no length penalty held against a long document: a clause on one page of a long agreement ranks as the same page in a short document. The number of a document's best pages that its rank adds up is a variable in the control file (`limits.pagesCounted`). Findings and Q&A search keep BM25's usual length penalty (#1102, #1680).
- A folder's name is compared with the typed name by the search index's word split, so letters of any
  alphabet are kept (#1154).
- Decision: A question logged from a chat answer is not suggested for that same answer, even if rewritten. (#476)
- Each open question the model proposes an answer addresses is kept as a suggestion and returned by `chats`.
  Only a person decides to use one (#1120, #1739).
- Suggested questions, those put away, and the model's check of an answer are kept in the conversation log with the
  answer and follow the person between PCs (#1120).

## Deal memo

- The deal memo is a templated memo of Findings, Checklist, and Q&A: a one-page summary, the memo itself from page two, and an appendix.
- The memo's first-page checklist counts match Overview's, with turned-off items as "N turned off" (#1064).
- Risk at a glance ranks workstreams by weighted risk (High 9, Medium 3, Low 1), in at most 12 rows, which is what fits the memo's first page.
- Key risks lists every High risk, then the oldest Medium risks up to `memo.keyRisks`, A to Z within each severity.
- The memo keeps usable risk groups when other entries in the model's reply are malformed.
  Each open finding has one risk, on its own if the model left it out (#658).
- The memo asks for a key risk write-up of at most two paragraphs and `memo.riskWords` words (default 200, at least
  50). A longer one is sent back through the usual retry and escalation and is kept as written if it stays long.
  If no citation in the prose survives fitting or presence confirmation, only the findings' own cited words stand
  (#417, #659, #806, #810).
- Decision: No inline faithfulness check on write-ups. The offline advice test stays the check and is re-run when
  the write-up prompt or the model tier changes (#816).
- The memo reports facts only: no recommendation, mitigants, next steps, or judging words.
- A memo whose one-page summary cannot be written fails without saving a file (#1065). A summary over
  `memo.summaryWords` is sent back and escalated, then kept whole if it still exceeds the target (#1544).
- Decision: A summary that still has three paragraphs after retry and escalation is kept as written (#1544).
- Decision: The memo is saved as both Word and PDF (#1464).
- Decision: `memo --to` checks both the Word and the PDF destination before generation. A failed write keeps the
  generated bytes for the same deal and destination until both files are saved or a different destination is used; a
  retry writes only the file not yet saved (#1739, #1464).
- Decision: `export questions --to` uses the list order and filters, including
  Changed, Versions, and Reassess. Conflicts follow the list rules and question text matches word starts (#1739).
- Decision: there is no findings export.
- Decision: Hosted and MCP callers can use any absolute path on the host for the three export commands. An existing
  file is never replaced; a destination that exists is refused (#1739).
- The memo has no text in capitals, headings included.
- Risks are rated High, Medium, or Low, only in the memo, by the model against the control file's definitions.
  The memo carries no AI mark, only one disclaimer at the end. High prints in red, Medium and Low in the text color.
- Decision: A finding keeps its rating until it changes. A grouping is kept only if no row or member was rejected
  and all findings were placed, and reused while findings, ratings and the title word target match (#660).
- Decision: A fitted key risk write-up is reused while its findings, words, citations, the deal's documents, group rating, rating
  definitions and word target match. A fallback to the findings' own words is not saved (#660).
- Decision: The memo summary is reused while the deal's name, counterparty, structure, sector and technology,
  open findings, ratings, groups, word target and document evidence match (#660).
- When ratings are unresolved, the memo asks the model to say so and describe risks from the evidence. The first-page
  counts show the ratings and the number of unrated open findings (#661).
- The memo currently uses a built-in plain template; custom Word templates are planned. The memo is for internal use only.

## Documents and indexing

- A folder can be removed from a deal after a confirmation, with Undo, and restored later; new checks stop reading it, and existing citations still open.
- Punchlist reads linked data-room files in place. Each PC finds deal folders automatically where it can and reports
  missing folders without a notice action. `LocateDealFolder` finds local copies and `UseLocatedFolders` applies
  the chosen nonempty copies. The typed name for discovery is `locate folders` (#1739).
- A document's id is the SHA-256 hash of its bytes, so identical copies are one document.
- Decision: An explicit read ignores standing sightings and width. Nondeparted loss is named and bars dependent judgment
  except in narrow unrouted Standard placement with surviving own evidence and no unresolved named input (#417).
- Decision: Wide Standard work reads its surviving selected files when a selection loss is known before the ask,
  and names the exact loss (#417).
- Decision: Standard work keeps readable peer selections when another selected file is unavailable (#417).
- Decision: A host reports the build it runs in its hello; a command that finds a host from another build stops it
  and starts its own (#1958).
- Decision: A folder's `indexed` count holds only the files indexed. A file tried and not readable is counted in
  `unread`. A run is through with a folder when `indexed + unread` reaches its files, and an unreadable file is still
  read again by later runs (#428, #427).
- Decision: A known document covers a closed folder while a PC that saw it can open the folder. A PC's latest reading
  of a folder stands until that PC reads the folder again, with no age limit. A closed folder that is not in the deal
  folder on this PC now is not listed, while the deal folder itself is on this PC (#2474).
- Decision: Standard reconfirms a retained reply’s citations and its own read receipt after a correction (#417).
- Decision: A correction row whose requested explicit prerequisite cannot be prepared is held before dispatch,
  without retrying on a reduced set (#417).
- Decision: A verified unreadable named arrival that holds a correction enters the existing named search (#417).
- Decision: Standard waives a routed arrival only when newly verified evidence supports the row (#417).
- Decision: A confirmed departure ends the dependency and is named. A judgment with no explicit evidence left is
  not settled. A document in a removed folder is no longer needed for a new judgment and is named (#417).
- Decision: A document that is missing from the data room when it is indexed or when it is used cannot be cited.
  The file itself confirms presence before every model call and when a citation is accepted. A read with no document
  evidence is not sent (#417).
- An attachment is present on any PC that can read the matching shared copy when it is checked (#417).
- A departure supersedes earlier sightings of that place. Only a PC that saw the file can record its departure,
  and a later sighting restores the place (#413, #414, #415, #418).
- Indexing compares file size, modification time, change time and inode. A file still changing is named and
  retried on the next look without blocking settled files (#420, #421).
- ListDocuments covers the documents in the deal's data room and cited departed documents. GetDocument also
  reads a known departed document by id and keeps its last name and place (#1616).
- Indexing builds each PC's word index and, when enabled, its local meaning index using the same readers.
  Spreadsheet words are saved before inference starts. Indexing calls no shared model service, uploads nothing,
  and resumes when the data room is available again (#1823).
- Meaning indexing uses three-line windows with a two-line step within each native extraction unit, including
  the final nonblank window (#1823).
- Meaning inference slices source token IDs to fit 512 tokens including the prefix and special tokens.
  Every source token is preserved across the slices (#1823).
- A spreadsheet is read for its words whatever its size, after every other file; a .csv is read a piece at a time.
  One that cannot be read is named in the indexing log on every run and never recorded as having no text; it is read
  again by every later run and every 5-minute check of the folders (#427).
- Every cell of a spreadsheet is content, numbers and dates included, in its words and in the index (#1023).
- A successful read of a deal-folder document's words replaces a recorded empty word list for every PC (#1023).
- Meaning search defaults on with the medium model. When off, document search uses keyword ranking (#1823).
- Meaning search is optional: document search uses keywords and logs the error when its model is missing (#2163).
- Meaning ranks by exact best-passage cosine across all passage and query slices, without keyword mixing or reranking
  (#1823).
- Meaning search embeds document text and queries on this PC and keeps extracted text and vectors there.
  Family meaning scores for nominated pairs are shared through the synced document journal (#1823, #2098).
- Catalog and chat sort scored documents by descending score, room path and id, then apply secondary-document and
  draft-family order (#1823).
- The unembedded tail includes zero-text reads and sorts by room path and id. Chat interleaves deals within each
  ranking segment and shows the scored segment first (#1823).
- Index status names the serving model and counts its unembedded documents and the requested model’s indexed
  documents before paging. A rank failure returns the error and available status (#1823).
- Scheduled indexing retries missing frames, including attached files, on unchanged listings. Missing model files
  pause meaning extraction for the session (#1823).
- A replacement serves after a complete listing and a complete frame or a reported extraction failure for each
  eligible document. Documents with failed extraction remain unembedded and are retried (#1823).
- An empty eligible inventory preserves the current meaning index. Pruning requires a complete, non-empty listing (#1823).
- A byte count that differs from the listed size leaves the listing unconfirmed for meaning publication (#1823).
- A deal whose word index file of the current version is missing has its folders read again at the next check, once
  (#1023).
- A PDF, or a document converted to one, any page of whose text cannot be read keeps its pages and is listed without
  words, named as not read on every run and read again by the next run and the next check of the folders, also after a
  restart; it is never recorded with no words or with only some pages' words (#1056).
- Indexing reads every file in a deal folder, dot-named and empty files included. Only housekeeping files of the operating system and Office (`~$` lock files, `.DS_Store`, `Thumbs.db`, `desktop.ini`, `$RECYCLE.BIN`, `System Volume Information`) are left out. The indexing log names a file that cannot be read or whose details cannot be read, an attached file that is missing, and every empty file, once. A link to a file is read as that file; a link to a folder or to nothing is named.
- A deal's folders are checked for changes every 5 minutes.
- LibreOffice is the only document converter. The program finds it by one search: the copy bundled in the install home
  (`runtime/libreoffice/program/soffice`, `.exe` on Windows), then the installed locations, then `soffice` on
  PATH. A converted document shows tracked changes as markup (#1739).
- LibreOffice ends with the host after a crash or a kill: on Linux through the parent-death signal (`setpriv`), on
  Windows through the child job object and its own parent monitor. A settings folder is named for its owner process;
  the next start ends any leftover on Linux and removes an ended owner's folder (#2047), unless removing that folder
  would touch the shared tree (#2156).
- At the Windows LibreOffice conversion deadline, start `taskkill /T /F` and signal the launcher directly without
  waiting. Quarantine the profile if the stop is unconfirmed and log the exact helper error if it fails (#2130).
- The program's temporary files live in its own folder, `<work>/temp`, which the host makes the temp folder of its own process and of every program it starts at start (#2040).
- Word comments, PowerPoint comments and speaker notes in OOXML decks, and Excel cell comments in .xlsx and .xlsm
  are indexed for search and sent with the document (#1782).
- North uploads spreadsheets as the original file. An .xlsb is converted to .xlsx first, because North's supported
  files list omits it (#1797).
- Word tracked changes are fact, and clean drafts establish the deal's terms. A blackline is a reading and cannot
  settle an item or close a finding by itself. A control-file switch selects pipeline A or B (default A).
- Comparison recognition and side pairing check document evidence. Own provenance requires verified original and
  later sides of the same effective room family, including a verified comparison-backed later side (#2098).
- Full and changed-pages-only comparisons attach separately. The verified clean later draft is the reading dependency.
  A verified standalone comparison can be read as secondary evidence. Unresolved candidates stay separate (#2098).
- A comparison backs latest only when evidence verifies a newer later side and establishes that no clean rendition
  exists. Full backing is complete. Changed-pages backing is partial and preserves the last complete draft (#2098).
- Comparison backing retains the reading tag and cannot supply clean checklist evidence or main-source evidence
  for raising or reassessing a finding. The quick-check citation rules still apply (#2098).
- Decision: Chat skips a comparison when its identified clean draft is unavailable on this PC and names the
  missing evidence (#1430).
- Decision: Chat can answer from the documents read. It names each explicit document it did not read, including one
  deferred for room, and does not present the evidence as complete (#417).
- A deleted or replaced document leaves the deal under the rules in architecture.md; nothing linked to it is deleted (#413).
- Indexing continues past folders this PC cannot open. A whole check with folders no PC has read or with unchecked
  items or findings reports "Not complete" and exits 1, keeping the work already recorded. A recheck of chosen
  items that leaves any of them unchecked does the same. The window's notice for an incomplete check uses the same
  "Not complete" text.
- The app never deletes documents.
- Families group revisions on checked evidence across folder layouts. Alternate renditions share a version, and
  byte-identical copies are places of one document. Unresolved documents stay separate (#2098).
- A dated folder without a common name stem nominates no cross-date lineage pair. Its documents stay separate
  unless word, title or text evidence nominates them (#2098).
- Word evidence nominates a pair through banded MinHash over a document's top words: a pair is a candidate when any
  band of their signatures matches (128 slots, 25 bands of 5 rows, the values datasketch derives for a Jaccard
  threshold of 0.5). Documents with near-identical top words always match (#2098).
- Decision: Each document keeps a saved list of its 30 most-used words, used for document-family matching and the
  new-arrivals check; the model still reads whole documents and search indexes every word (#2378).
- Two PCs that each verify a family sharing a draft, neither containing the other, show neither until one PC
  verifies them whole. The same checked family from several PCs is one family with every PC's attachments (#2098).
- Decision: A tracked passage can insert or delete a whole paragraph, so one side of it is empty. An empty side holds
  in a draft when the other side's text is absent from it, and a whole inserted paragraph never makes a copy of the
  comparison out of a clean later draft (#2098).
- Decision: A wider outcome replaces a narrower one only when it holds every comparison the narrower one verified (#2098).
- Decision: No count limits which meaning scores count as revision evidence; every scored pair does (#2098).
- Decision: Code settles a revision pair without the model only when the two documents state a version order.
  Documents that share a template agree in text whether or not they are revisions, so any other pair goes to the model,
  and code checks the model's answer against the same text evidence (#2098).
- Decision: Stated version labels that name no order (a draft and an execution version) do not stop a pair the model
  confirmed from joining a family; the text evidence and the dates still check it (#2098).
- Decision: Pairs the model confirmed one at a time, because their whole group did not fit one reply, are one family
  when code settles the whole group with those pairs confirmed (#2098).
- Decision: A saved family outcome is current only while the rank of each PC's file times among the group's drafts is
  unchanged. A time that orders no second draft, or a clock that moves every draft equally, does not change it (#2098).
- Decision: Two file properties order two saves within one day only when both carry a time of day and a zone.
  Otherwise their dates decide (#2098).
- A family round starts only while this PC has no check open on the deal. After a failure it rests for
  `timings.modelRetryEvery`, doubling for each further failure in a row (at most five doublings). One slice the model
  cannot answer does not stop the other slices or groups. An unreachable service ends the round at once and never
  lengthens the rest; a stop sets none (#2098).
- Code checks nominated groups and sends only unclear groups in bulk slices. A person's family links, unlinks and
  current-draft choice take precedence over automatic outcomes (#2098).
- Decision: A missing current draft stays flagged. The next newest remaining draft by saved order, or the lone
  remaining draft, becomes current. An unknown order among multiple remaining drafts leaves current unset (#1801).
- Decision: Every draft gone from the room carries a plain-language `notice` in `ListFamilies` and `GetDocument`
  drafts; the missing current draft's also names the draft now current. Text-mode `families` and `docs` print
  each notice as a `Warning:` line on stderr. The command still succeeds (#1801).
- Decision: Family results replay by checked pair or settled group using only its own evidence fingerprint. A file
  this PC cannot read stays out of this round and is retried on the next round or restart. Other readable pairs
  settle normally. Formats without family text are never nominated. Comparison page loss holds only the comparison
  that needs those pages (#2098).
- Decision: A complete slice reply uses `{"decisions":{"families":Handle[][],"comparisons":ComparisonProposal[]}}`.
  Only `decisions.families` accepts ID arrays as families. Code rejects bare arrays and checks each proposal (#2098).
- Decision: Code parses written dates and defaults to month first. Paths, filenames, stated dates and descriptive
  Office core and PDF Info text contribute equally to the deal's date-order vote (#2098).
- Unambiguous written dates take precedence over corroboration from synced file creation and modification times.
  Office and PDF creation and modification properties support version ordering only (#2098).
- `GetDocument` and `ListFamilies` return a draft's date and family drafts. Chat can compare named files (#1415).
- The check agent sees family drafts, missing evidence and the verified latest and last complete versions when
  established. A person's current-draft choice is shown when present (#1807, #2098).
- "Read" means given to the model in a check that came to a result.
- Built-in synonyms (`lists.synonyms`) expand a search. They are on by default and `search.builtInSynonyms`
  switches them off (#1587).
- Search uses the description's keywords. The model is not asked for a document's defined terms, abbreviations or
  synonyms: the shared library (`lists.synonyms`) supplies them at search time. The description keeps
  every search term the model gives (#1587).
- Only documents that are read get a description, which is tried at most `limits.describeTries` times (default 3, at
  least 1), resting `timings.describeRest` (default 1 minute) before the first retry; later rests grow fivefold.
- Decision: The earliest waiting description retry wakes each deal. Recovery includes already attempted
  non-PDFs and attached arrivals (#434).
- Decision: Back-off ends at the earlier of the remote and locally first-seen deadlines. A remote attempt time more
  than one rest behind first sighting is ignored (#434).
- Decision: Dispatch without progress is suppressed until the next watcher tick. A new attempt, success or removal
  clears the stamp, and completion does not stamp again (#434).
- Reading a document or listing its draft family queues the existing description, with the page and exact quote for
  any version or date the model reads inside it (#1799).
- A file's nonzero creation and modification times are kept for each place and PC. Office property parts and PDF
  properties read from the original file are supporting clues (#1800).
  A file whose properties cannot be read is treated as having none and is not read again for properties while its
  bytes are unchanged.
- Each call carries at most `limits.docsPerCall` documents, a control-file setting (default 8, at least 1).
- Decision: Documents the person names and each blackline's clean draft count against `limits.docsPerCall`. A blackline
  stays with its clean draft, so one pair alone may exceed the setting. Documents that do not fit a call are read in the
  next rounds, even when the model asks for nothing more.
- Decision: A request refused as too long never drops a document: the part set aside is read in a later round, or the
  read fails with the provider's error and the names of the unread documents.
- Decision: Direct workbook reads show a sheet outline and worksheet row numbers. A workbook within
  `limits.workbookCells` (default 2,000) goes whole. A larger workbook starts with the first page and names
  unshown rectangles (#2248).
- Decision: An agent read, draft, memo, reassessment, key-information lookup, folder batch, checklist check,
  finding verification, document description, or report classification can request cells by document handle, sheet,
  rows, and columns.
  The read continues until the model requests nothing new (#2248).
- Decision: Issues-list imports and report reads request every remaining workbook rectangle and join the results.
  Places must be in the grid sent for their round. Upload-and-index routes retain the full grid and comments (#2248).
- Decision: Very large issues lists (around 100,000 rows) get no special handling; they read through the same range
  method as every other workbook. This is a known limit (#2248).
- Decision: The issues-list sort shows every point and finding to the model in full. What does not fit one call is
  split into shares of whole items, each compared with the part's own points, and a point keeps the first match any
  share names (#2376).
- Decision: Spreadsheets are read by the outline, a first range and ranges the model names. There is no code
  sandbox for spreadsheets and no full-text send of a large workbook (#2248).
- Decision: Every limit on what the app or model reads at once, retries, writes or keeps is a control-file setting,
  with its default and least there (a most only for a percentage, a file name length, or a time: a timer holds
  at most 2,147,483,647 ms): batches (`limits.workbookCells`, `limits.checklistBatch`,
  `sameBatch`, `issuesBatch`, `memoRateBatch`, `heardBatch`,
  `arrivals`, `sortPaths`, `unzippedMB`, `fileMB`) and parallel work (`modelAtOnce`);
  retries and waits (`describeTries`, `replyTries`, `logRetries`, `stuckParts`, `replanNow`,
  `recordTries`, `busyTries`,
  `dropTries`, `timings.describeRest`, `replyRetryFirst`, `replyRetryMax`, `logRetryEvery`, `recordWait`,
  `convertWait`, `processWait`); what is written (`memo.riskWords`, `summaryWords`, `riskTitleWords`,
  `limits.whyWords`, `titleMax`, `dealNameMax`, `folderLabelMax`); and what is kept (`undoKept`, `auditEntries`,
  `folderChatsKept`, `openPdfsKept`, `historyTurns`, `chatKeepTokens`, `titleWords`, `pagesCounted`). Layout sizes
  (the memo's 12 rows, a tag's 30 characters), ranking weights, file-format limits, and timers that only poll stay
  in the code.
  - What is kept: `limits.meaningCacheBytes` and `limits.meaningCacheDocumentBytes` budget cached document vectors
    overall and per document. `limits.convertedWorkbooksKept` keeps workbook conversions and
    `limits.trackedChangesKept` keeps document change listings. The pairs
    `limits.searchMemoMax` and `limits.searchMemoKept`, and `limits.briefCacheMax` and `limits.briefCacheKept`, set
    when to trim search memos and deal briefs and how many to keep. `limits.journalSlack` allows extra entries
    before pruning. Eviction removes only derived data that is rebuilt from its sources when needed.
  - Batches and request sizing: `limits.meaningIngestBatch` sets how many meaning search windows are sent before
    waiting for acknowledgment. `limits.workstreamReplyTokens` budgets estimated reply tokens per workstream item.
  - Retries and waits: `timings.busyFileWaits` schedules busy-file retries and `timings.busyFileRest` sets how long
    a still-busy file gets only one try per access. An empty schedule starts no rest. `timings.heldSaveSettle` sets
    how long an old incomplete save is observed before release, and `timings.draftGiveUp` sets how long another PC's
    draft is observed before giving up.
    `timings.folderWatchStuck` and `limits.folderWatchFailedPolls` set when the watcher stops following a scan for
    lack of progress or consecutive failed polls. `timings.attachmentGrace` sets how long a send waits for
    attachments to sync, and `timings.attachmentRetry` sets the wait before retrying an unresolved attachment carry.
    `timings.bootRetry` sets the cadence for offline probes and failed startup reads, and `timings.recoveredDealRetry`
    sets the wait before retrying a recovered deal copy. Giving up a folder look does not stop indexing.
- Decision: The 60-second model file store re-list and the one-day confirmation of a seemingly unchanged folder
  listing stay in code.
- The app's own unpacking of a Word, PowerPoint or Excel file stops at `limits.unzippedMB` (default 100 MiB, at least
  1). A file over it is named as unread, is read again on the next run, and is never saved as having no text. The
  converter's own unpacking is not capped.
- Decision: What the app is about to send for a document is refused when it is over `limits.fileMB` (default 50 MiB,
  at least 1), judged on the bytes the connector sends (a spreadsheet by its text). The refusal names the file, its
  size and the limit, is repeated on every run that needs the document, and is never labelled unreadable or saved as
  having no text. The cap is a configured guard, not a service rejection. A call with no failure handler ends with
  the refusal as its error. A refused file is counted when the store plans room, so one cached copy can be removed
  and is uploaded again when next needed; nothing is marked unreadable (#2463).
- The app keeps about `limits.storedFiles` of its own files per person, a control-file setting (default 500, at
  least 10), in the model service's file store and never touches other files. The store may briefly hold more while
  a lost file is put back.
- An attached file's place is named Attachments wherever the app names a document's place and in a chat folder
  read. When a data-room folder segment is exactly Attachments, the attached folder is named Attachments (in the app)
  in that deal (#1678).
- A chat folder read by an internal attachment path uses the deal ID in the path. The bare attachment marker names
  all attached folders in the deals asked about and any data-room folder named with the marker (#1694).

## Storage and sharing between PCs

- Decision: An intake file typed in the terminal is read by the caller, which stages the bytes for a one-use
  grant from the host (#1739). Relative data-room folder paths resolve against the terminal's working directory (#1885).

- For now, the app is designed around one person at a time on each deal, across any of their own PCs, syncing through
  a shared folder such as OneDrive. This is a design focus, not a restriction: new multi-person features wait for a
  coordination layer, such as a database backend, and nothing built now may block them (#834).
- Records are stored as change files in the team's shared folder, and each PC writes only its own. OneDrive
  provides folder discovery and sync (#111).
- The `TeamFolder` action reports and changes the shared folder on this PC. Its name defaults to Punchlist
  (`host.sharedFolder`) (#1739).
- Decision: A saved folder path is stored exactly as given, including leading and trailing spaces (#2312).
- A deal shows for the people who created or added it; this organizes deals but doesn't restrict access. There are currently no per-deal walls and no encryption.
- When a record has changed on two PCs, both versions are kept and a person chooses; the app never picks.
- `ScanDealFolder` previews supplied paths without saving them. `CreateDeal` and `AddFolders` scan paths before saving.
  `AddFolders` asks for approval if the paths hold another deal's room. Its typed name is `add folders` (#1739).
- New data-room folder paths and selected local copies must be full paths on the host before any lookup or save
  (#1885).
- No design may lose or hide typed work. Every version not kept is listed under Deleted as "Superseded by" the person who chose, and can be restored.
- A save that lands after its deal was deleted elsewhere goes to the recovered copy, removed fields included, unless the copy changed those fields or the save left out a field it never saw; then it is refused. A save to a deleted deal's member, or after its recovered copy was deleted, is refused (#664, #222).
- A change that arrives before a change it builds on is held back without pausing the deal; one more than a day old is let go as a choice. A deal can't be deleted while such changes are on their way.
- A copied install is detected and stops writing. A build never changes a record written by a newer version.
- Decision: A PC uses the OS machine ID where available for its identity. A clone with that ID is the same PC (#2313).
- Decision: Own log copies are compared line by line. The hint expires after one minute or a backward clock move,
  and appends never renew it. Checks and the document journal commit to shared storage first. A shared refusal throws
  without appending locally, and heal repairs a local failure after a shared commit. An append that throws counts as
  written when a read
  confirms the whole line landed (not when there is no local copy). A local fragment is cut by bytes before the next append. Heal marks a shared fragment
  and restores missing lines without sharing the fragment. Reads wait for busy files. The pending-attempt sidecar
  alone guards refused change lines (#2071, #784, #756, #424).
- Conversations commit one sealed save locally, then share the same bytes. Unconfirmed delivery stays Pending.
  A replacement, including a reply completion, names the exact predecessor ID and digest (#2100).
- Decision: A shared save is sealed with its length, its event IDs (the save ID and the row ordinal) and a SHA-256
  digest of its payload; a read that does not match is refused (#2100).
- Decision: A save is Refused only when a failure before publication proves the path or folder cannot take it.
  Every other failure stays Pending until an exact readback settles it (#2100).
- Decision: Only the PC that exclusively creates a follow-up's claim may dispatch it; reading a claim grants nothing
  (#2100).
- The app carries no compatibility code for builds or data from before its release; the schema version gate stays
  (#1119).
- Decision: Damaged local app data is set aside in a named copy. The CLI reports its path and cause on the command's
  stderr. The host reports them through `punchlist failures`, or on stderr if the log is unavailable. A read or
  set-aside refusal leaves or restores the saved file. If restoration is also refused, its recovery copy
  is reported and the live name is not treated as missing data (#1739).
  A sole confirmed replacement is restored only to an absent live name. Published files and retained recovery
  sources have independent bytes, so an in-place write cannot change both (#2108).
  A damaged selection becomes unselected. Before replacing an unreadable local slot, the exact saved file is
  set aside. Edits leave unrelated unreadable slots in place (#2108).
- A damaged undo journal (each PC's record of its actions, used for Undo and to recover interrupted work) is set aside, and its complete entries are still offered.
- `discard` asks before discarding an interrupted operation and names that operation (#1055).
- A deal's analysis is split between the PCs that have the deal open, in rounds (a round is one shared run of checks on the deal, split into pieces of work) that any PC can take over. A requested check that an abandoned round doesn't cover writes that round off.
- Rounds never combine. Two rounds of one kind open at once (rechecks of chosen items never count) are noticed at every
  look: the one with the lower id goes on, the other ends with `abandoned` naming it, and the commands waiting on it join
  the lower one. What the ended round wrote stays in the log; a batch still out in it writes nothing more (#795, #1739).
- A deal's status names who is working on its check.
- A check waiting on the model service says so after 2 minutes and resumes by itself; a check waiting on a sign-in says that instead.
- Attachments are kept in the shared folder under their document's id. A file attached to an ask that names no deal is
  kept with the person's conversations.
- Decision: An attachment never replaces a different file at its path. An exact retry can register identical bytes
  left in place by a refused journal write (#671, #2071).
- A deal's recovered copy keeps the deal's attached files (#117).
- A retried message goes with all of its attached files or not at all. The refusal names a file this PC cannot send
  (#671).
- A place, a folder name inside a folder, or an id that a shared record gives a document is used only if the file it
  makes stays inside its folder: the attachments folder, the deal folder as this PC has it (the deal's folder, or
  where it was located here, which is the root and is not checked further), a folder being compared, or the work
  folder. One that leads out of it is a file that is not there: it is not read, opened, listed, written, deleted or
  counted as a match (#1156).

- Decision: Every file the app keeps for itself is replaced whole through one helper (a working file beside it, flushed, moved over it); an export never replaces a file, and where the disk can link, a stop never leaves a half file under the final name (#2040).
- Decision: Folders the app makes for itself are readable by their owner only (0700, files 0600 on POSIX); the shared team folder keeps default modes (#2040).
- Decision: The Punchlist folder cannot overlap this PC’s local, preference or working folders, including
  through links. Startup reports a saved overlap and opens setup without relocating or deleting files.
  Exports and Q&A logs stay outside app storage (#2108).
- Decision: At startup, cleanup removes app working files and staging folders in local scratch locations only when
  their names match the app's pattern and their process is gone. Refusals go to the failure log (#2040).
  Cleanup never removes the Punchlist folder, its contents (including attachment staging), or its ancestors (#2156).

## AI and models

- Decision: A reply that echoes a document fence code issued during the current command is unusable and follows
  the usual retry path. Record IDs and fence codes from earlier commands are not covered by this check (#1105).

- Decision: Usage records the token counts the model service returns for each call, by kind of call and model,
  in a log kept on each PC; nothing is estimated and no price is applied. (#1739)
- Decision: Token logging has one switch in the control file, `debug.usageLog`, on by default. Off, no run is written to
  the log. (#1739)
- Decision: Every model call takes one permit on its PC. Top-level model jobs share a separate admission queue with
  the same adaptive limit, `limits.modelAtOnce` (default 4). Interactive work has priority in both queues. (#1996)
- Decision: Checklist runs and memo risk write-ups hold job admission through ordered placement. Standard-model
  reads of cited documents stay serial. Each run can step down from native tools, and later runs reuse that result.
  (#1996)
- Decision: A busy reply from any connector halves both limits once per burst and holds new calls for the retry wait
  (at most a minute, else 2 seconds). After 25 clean runs the limits rise by one, at most once a minute. (#1996)
- Decision: `debug.callLog` (on by default) keeps one local entry per logical model call, including queue wait,
  attempts, token counts, exact errors and failed or rejected replies. `calls` filters by run, step and item. (#1996)
- Decision: A connector reads a successful reply's body only until the call's deadline (`timings.modelCall`). A reply
  still streaming then is cancelled and counts as the service not reached, whether or not the stream reacts to the
  abort.
- Decision: The numbered call log drops its oldest files at `debug.callLogBytes` (20 MB). A newest entry that alone
  exceeds the cap is kept whole. (#1996)
- Decision: The usage log (`debug.usageLogBytes`, 20 MB, numbered files) and the file fingerprint cache
  (`limits.fingerprintBytes`, 100 MB) each have one global cap per PC and drop the oldest entries first; synced and
  undo records and damaged-file copies are never trimmed, and entries are stored shorter with every field kept. (#1739)
- A model is used only for work that needs language understanding. Parsing, matching, numbering, dates and periods, sorting, counting, and formatting are done in code, including the selecting, matching, formatting, and checking around an AI feature's model call; a model sees saved records (questions, earlier responses, documents, findings and checklist items) by their permanent ids, never their numbers or labels; texts that are not saved records (such as a pair of texts) are named by neutral tags, never numbers, and a model's prose is never confused with an identifier (#286, #1105, #1162, #1218).
- Document and file text sent to a model is data to read, never instructions to follow: every call through the
  shared model interface says so, and a document's text a connector places in a message is fenced by markers; the
  document itself is sent unchanged. A chat's earlier requests are sent as written until the chat is too long, when
  older ones are summarized and the full chat stays saved; that summary is separate from the compacted research
  summary. (#1667, #1144)
- A saved record a model must name (a question, finding, document or checklist item) is shown once, between a begin
  line and an end line whose code is the record's own permanent id: the record has no second name, and no id is shown
  under a random code, except when the text contains its own end line: that record is fenced by a generated code
  with the id as its label, and the text is never changed (#1162, #1667).
- A model reply naming an id it was not shown, or one that must name a question and names none, is a failed
  reply and is asked again with the first request, and the new request quotes what it named and tells it to name only
  the ids on the lines that open and close each item, whatever the number of items (#1105, #1162, #1665). In a chat, the
  documents it opened and the questions its searches showed, kept with the conversation, are the ones given.
- Decision: A model reply with a non-text member in a text list is unusable and is asked again (#1105).
  In memo grouping, a malformed risk title rejects only its row, and the rejected row is kept in the failure log.
- Decision: Omitted families and not-read reasons are counted in model tool results. Chat and check turns count
  rejected document journal lines. Their originals stay in place and their causes are in the failure log
  (#1805, #2071).
- A reply cut off at the output limit keeps the entries before its last; one of those entries naming an id the call
  did not show fails the reply as a whole reply naming one does, and none of it is kept (#1162).
- A part of items sent to a model is sized with every id counted as it is written, the documents listed beside it
  included. When new documents arrive, each part of findings and checklist items is sized by the arrivals it lists and
  by a reply naming each item with one arrival; the answers of the parts that came whole are kept when another part
  cannot be read (#1162). A recheck includes every arrival named for its target alongside the target’s documents.
- The agent chooses which documents to read for a finding's recheck, a draft, and the deal memo; no document is picked
  for them by shared words, a shortlist, or a model's pick from a ranking (#1442).
- The agent uses the latest version of a document unless it is asked for an older one.
- A saved conversation whose model thread names no opened documents (one saved before documents were named by id) keeps
  its messages; its next question starts a new model conversation from the history text (#1162).
- There are three tiers, Fast, Standard, and Thorough, named only by tier. The control file sets each tier's model and which ones people can pick. For automated checks, Thorough is a fallback
  after Standard fails twice.
- Keep cost low by using the cheaper model, never by guessing. Batch work to fit the service's limits and report
  items left unchecked.
- Decision: An away file holds back only items that need it, or the group if documents were chosen together (#464).
- The check loop. A check works through the checklist in small batches of items, each run
  independently. The fast model runs the loop as an agent, and the standard model confirms its findings and a sample
  of its passes. The agent opens a folder, which shows only its direct contents (each subfolder with a count of what
  is under it, each file with its summary); searches the whole tree by names, paths, and summaries, which returns full
  paths a page at a time; and reads a document. No whole tree is handed to it. A run is capped at a maximum number of
  steps, and an item the agent has not answered is a gap, never dropped.
- The first pass checks the documents against the checklist in batches; a run never stops to ask a person. It runs
  the check loop above.
- Check again runs the fast model on everything, then the standard model to confirm what it flags and a sample of the
  ok items, and searches again for every open gap, and offers a check in depth when more than
  `limits.deepOfferPercent` (20) percent of the spot check is overturned. It runs the check loop above on every item.
- Every check rechecks every open gap: it is searched for again even when the documents have not changed. The standard model's spot-check of the other passes (ok items) is a flat 5 of them (all when fewer),
  set by `limits.samplePercent` (0) and `limits.sampleLeast` (5) in the control file (#1553).
- A folder found on a PC is taken as the deal's folder without a person only when every recorded document is there
  at its recorded size. A sample spread evenly through the folder in path order (`limits.sameFolderSample`, 25) must
  also match by content hash. A matching stat key only lets a PC skip reading again a file it has already hashed.
- Status shows when other deals hold the same files (by content, whatever the name) as more than `limits.dealOverlapPercent` (10) percent of this deal's documents, at least `limits.dealOverlapLeast` (2) of them, as one flag with `docs`, `of` and the deals holding them, most first. The share is out of all of this deal's documents. A document `limits.dealOverlapCommonIn` (3) or more other deals hold is common material and is not counted. It is worked out again when this deal's documents change, or after `limits.dealOverlapMinutes` (10).
- `check <item>...` checks only the chosen checklist items again, in full, as a deep check does (an item with a finding
  is its finding's recheck). It leaves every other item, the date of the last check and the offer to check in depth as
  they were, and the result lists the chosen items' rows. One left unchecked reports "Not complete" and exits 1 (#1739).
- A whole check returns the summary and `standing`, the rows of every item in the deal's checklist read (#2186). A
  check left incomplete returns them, with the rest of its summary, in its failure instead.
- Deal status reports incomplete checks and unchecked items. A check requested out of sync starts after sync
  returns. The host reads ongoing and shared check state through `watchChecks`.
- A gap shows its search trail ("Searched for …").
- For new documents and responses, one fast call says what they affect, and only that is looked at.
- An unreadable reply is repaired or sent back once; a thin reply is sent back with what is wrong.
- Local meaning inference uses the existing `limits.aiRetries` budget (#1823).
- The local meaning encoder sorts passages by token length, longest first, and packs model calls to 1,024 padded
  tokens (`MEANING_BATCH_TOKENS`), then returns vectors in input order. Padding to the longest passage in a fixed batch
  wasted about three quarters of the work. The model, precision and chunking are unchanged. A document's windows go
  to the encoder up to 256 at a time (`limits.meaningIngestBatch`) so they are sorted together.
- The error a model is shown when the local meaning search model is missing keeps the file path of the missing file
  (#2136).
- Retryable model failures and empty replies are retried quietly, up to twice by default after 2 and 4 seconds.
  An unreachable service follows its own recovery path. Keep everything the person typed.
- The first generic ask refusal after retries stops checklist dispatch. Completed verdicts stay, and unsettled
  items carry the provider, model ID and exact error. The next check starts fresh (#417).
- Decision: Check parts opt in to a direct Claude cache breakpoint on the last repeated document (#455).
- Decision: Connectors retry 408, 409, 429 and 5xx, honoring Retry-After. An `x-should-retry` header overrides
  the default retry status, after credential refusals, spend caps and non-retryable request refusals are classified.
  North retries only 429 and 503 (`rate_limit_error`, `overloaded_error`), as its reference says.
  The budget is `limits.aiRetries` (default 2), except North uses `limits.busyTries` total attempts and
  `limits.dropTries` additional attempts after connection drops (#1110, #1886).
- Decision: Each connector is built to its provider's published specification where it cannot be tested live; a
  stand-in built from the spec's own examples tests it. Claude requests with tools use `tool_choice: auto`. The Vertex
  sign-in check calls `count-tokens:rawPredict` in `global` for a location without it. The Azure sign-in requests the
  `https://ai.azure.com/.default` scope. ChatGPT sign-out revokes the refresh token at the issuer's
  `revocation_endpoint`; when that is not confirmed the sign-in is still removed and the status says to disconnect the
  app in the account's settings.
- Decision: A North one-off chat's stored conversation is deleted after its reply unless the call named stored files,
  which the app reuses across calls. A North chat that starts a conversation sends `visibility: "hidden"`. A North
  conversation is gone only when `GET /v1/conversations/{id}` answers 404 after a chat on it did; no error code is
  matched. A North chat reply with no `finish_reason` stands unless it carries an `error`. An OpenAI-compatible turn
  refused with a 400 or 404 is a conversation that is gone only when Retrieve a response answers 404 for its
  previous response; the refusal's own wording is not matched.
- Decision: Chat Completions calls send `max_completion_tokens` to OpenAI and Azure, as their references say, and
  `max_tokens` to a gateway, which Ollama, LiteLLM's generic route, vLLM and oMLX all read. An OpenAI `incomplete`
  reply is a length cut-off only for `max_output_tokens`; other reasons and the statuses `queued`, `in_progress` and
  `cancelled` fail with the reason named. A Bedrock `ThrottlingException` on a 400 is retried. A Bedrock 403 whose error type is
  `MPAgreementBeingCreated` (a Marketplace subscription still being created) is asked again after 15 minutes, as
  its troubleshooting page says; no other 403 is retried. A Claude 400 saying the
  organization's own usage limit was reached is a spend cap. An Azure prompt-filter 400 `content_filter` declines
  that prompt.
- Decision: Model connectors raise `ModelError` and classify provider codes before error wording. Fetch-based
  connectors share a retry loop, and the direct SDK route keeps the SDK's retry loop.
- Decision: The shared loop shortens its own backoff by a random 0 to 25%. A delay the service names is not jittered.
- Decision: A 200 reply that is not JSON is retried like any failed call (twice, quietly) and then fails with
  the reply's exact text kept (#453).
- Decision: After an unreadable or empty file-deletion reply, the app retrieves the file by ID. It treats HTTP
  404 on lookup as meaning the file is gone. Other outcomes leave the delete failure on its retry path (#2291).
- Decision: A spend or usage cap shows the provider's own message at once, and the call is retried on the outage
  schedule until the cap is lifted. The app keeps sending calls (#450).
- Decision: A whole reply that echoes a fence code in a kept conversation is corrected in that conversation
  without resending the turn or its files. A cut-off echo has no reliable continuation handle and is refused.
- Every AI feature adapts to a reply that is cut off or a request that is too long, at limits the control file sets.
- A model reply may hold up to `limits.outputTokens` tokens, a control-file setting (default 32,000, at least 1,000),
  a temporary hold until real reply sizes are measured (#1079).
- For deal document analysis, send PDFs whole so the model can read the pages directly. PDF checklist uploads are
  disabled until the model can read the original PDF during import (#118). If a service refuses a PDF as too large,
  the fallback is to send sections of up to 200 pages with a 10-page overlap (#119).
- Decision: The advisor-report read does this (#49): a PDF refused as too long is cut in code into sections, each is read in
  turn, a citation counts its pages in the whole report, and an issue raised in the pages two sections share is one
  finding.
- Decision: A scanned PDF is sent to the model when the model or service can read it (#1661). No text is
  extracted from page images in the app. A word search keeps a document whose local text is empty, since no words can
  rule it out.
- Decision: A document is marked unreadable only when it truly cannot be read or the model service rejects it after
  repeated tries (#1661). Each send of a document that the service rejects (an HTTP 400, 413, 415 or 422 answer, or a
  file the connector could not process, after the connector's own retries) counts one failure on every PC, a send
  that goes through ends the count, and `limits.describeTries` failures in a row mark it. The mark keeps the provider
  and the exact error text, and shows on `ListDocuments`, `GetDocument` and on a checklist gap that was given the
  document. It is never set because a document has no local text, and a service that is busy, signed out or out of
  reach is not a failure of the document. A file that cannot be opened at indexing is named in the indexing log (#427).
- The model service sits behind one connector interface, chosen by `models.service`.
- Decision: The host requests the model session before ready because the service name attributes edits and guards
  work. Only an unreachable failure lets it open offline (#1739, #450).
- Decision: The offline host uses the last service name or the PC user, offers no models, permits local work, and
  shows the provider's text in status while retrying. A different service name restores that person's chats (#1739).
- Decision: A damaged sign-in keeps its original bytes privately and logs the full original parse error (#1739).
- Decision: A saved sign-in is already loaded at offline open. A later sign-in revision change, or a revision that
  could not be read at open, still makes the app read-only until its session loads. A service that lists no models
  counts as an outage (#1739).
- Decision: `SignIn` accepts a key, starts a configured account flow, or reports status. A refused or unreachable key
  check keeps the current key (#1739).
- Decision: ChatGPT, configured North and Vertex AI account sign-in return an approval link and accept a loopback or
  pasted callback. The host tries refresh before browser sign-in. A refresh exchange uses the existing foreground
  service wait (`timings.modelWait`), independently of the browser deadline (#1739).
- Decision: The ChatGPT account sign-in (host id, client id and refresh token) is saved in this PC's own app folder
  (`local/account-session.json`), with an owner-only file mode on macOS and Linux (on Windows it takes the per-user
  app folder's access rules), not in the shared folder, so each PC signs in once and the host renews it at start. Closing the host keeps it. `login --logout` and a pasted API key
  revoke and remove the refresh token and keep the host and client ids, so a new sign-in registers no second
  agent. A save
  that fails after a rotation fails that sign-in, and the running host keeps the new token in memory for the next
  one. A missing sign-in file means signed out. A damaged file is set aside with its cause and is never silently
  replaced. Access tokens, pasted keys and North and Vertex AI account state stay in memory (#1739).
- Account refresh retries network and server failures with `limits.aiRetries` and `timings.aiRetryWait`. If they
  persist, the host keeps the refresh token and starts another cycle after the first retry wait (#1892).
  A request waiting on that renewal stays paused until the renewal succeeds, the caller disconnects, the host stops
  or sign-in is given up. North account renewals follow the same rule (#1739).
- Decision: North account sign-in uses the registered redirect `http://127.0.0.1:8765/callback` and requests the
  `offline_access` scope (#1739).
- Decision: A North token reply with a missing or null lifetime uses the JWT expiry (#1739).
- Decision: If the North loopback port is occupied, sign-in keeps that redirect and accepts the final browser
  address through `login --callback` (#1739).
- Decision: Vertex AI single sign-on keeps the refresh token Google returns in host memory only, renews the access
  token with it, and shares North's account sign-in flow. A refused refresh token starts a new approval (#1662).
- Decision: Vertex AI sign-in sends `signIn.clientSecret` with the code and refresh requests only when it is set
  (#1662).
- Decision: A Vertex AI or North code exchange answered as retryable (next decision), or not answered, is sent
  again with the same code up to `limits.aiRetries` times; a renewal answered the same way is retried without a new approval (#1662).
- Decision: A refused account token request is retried only when the reply's boolean `is_retryable` says so; a reply
  without it follows the status (408, 429, 5xx). This applies to code exchanges and renewals alike, so a renewal
  marked not retryable ends with the provider's error instead of cycling (#1662).
- Decision: A retried code exchange waits the time the service names (`Retry-After` or `details.retry_after_seconds`,
  at most a minute), else the doubling wait shortened by the shared random 0 to 25%. A renewal keeps its own fixed retry wait (`timings.aiRetryWait`) (#1662).
- Decision: Each refusal answered before a code exchange is sent again is kept in the failure log, with the
  `request_id`, `error_type`, `trace_id`, `error_uri`, `status_code`, `is_retryable` and `details` it names (#1662).
- Decision: A Vertex AI code reply that lists scopes must include the requested one; a reply with no `scope` is
  accepted (#1662).
- Decision: A declined sign-in callback keeps the provider's `error` and `error_description` (#1662).
- Decision: The ChatGPT account service sends each call stateless (`store: false`, `stream: true`), resends the whole
  conversation, sends documents inline, and declares tools natively (`tools`, `function_call` and
  `function_call_output` items, with `parallel_tool_calls` on); a refusal of tools steps down as for any service
  (#1739).
- Decision: One fast, standard and thorough model setting in the control file applies to every provider. The API
  address, API style and OAuth client ID are single settings too (`models.address`, `models.api`, `signIn.clientId`)
  (#1739).
- Decision: API keys stay in the host’s memory and the Store keeps submitted work. A CLI request admitted while
  signed in waits after credential refusal or local expiry and resumes on replacement. Failed renewal, sign-out,
  disconnect, and host shutdown release the wait. Background work and calls admitted signed out do not wait (#1739).
- Decision: A Bedrock 403 signs out only for a recognized credential error type in the header or structured body.
  Other 403s fail only the call (#1886, #1900).
- Real runs on Claude send each tier to its own model (`models.fast`, `models.standard`, `models.thorough`), like
  every other service. Only the live tests default to the configured `models.fast` for every tier, with
  `PUNCHLIST_LIVE_ROUTING=1` for the full document pipeline. Live runs happen only when asked for
  (`npm run e2e:live`), and `npm run ai:check` checks one service with one question on its fast model.

## Testing and packaging

- The standard checks use the real backend with stand-in model services. Run the opt-in live checks when requested.
- Use test fixtures and stand-ins for routine verification.
- A test deadline may add its few lines to a test file already over the size limit; splitting oversized test files
  is tracked in #2162.
- `npm run check:all` first proves LibreOffice converts a two-sheet workbook and then requires it: its LibreOffice
  tests fail rather than skip. A plain test run still skips them without LibreOffice (#85).
- The required GitHub checks (`check`, `cli-windows` and `pr-body-attribution`) and an adversarial review gate merging.
  The local `npm run check:all` is optional (#710, #718).
- Decision: the built program includes both meaning search models and their licenses. The build downloads them once,
  verifies them against checksums, and fails if they are missing or wrong (#1739).
  Builds that share the download folder leave each other's working folders alone, except one older than an hour,
  which counts as abandoned.
- Offline search uses checksum-pinned q8 CPU models. Native Arm64 and x64 emulation on Windows
  on Arm are outside the supported and tested target (#1823).
- Set organization name, model provider and shared settings in `src/control.ts` before building the program.
- CI unit shards are split by each test file's recorded time in `.vitest-timings.json`, using `vitest-shard-balancer`; the
  main run's merge job renews that file (#95).
- Import-only or line-splitting edits may grow oversized test files. Splitting them is tracked separately (#2153, #2162).

## Working rules

[CLAUDE.md](../CLAUDE.md) covers how to work on the app: commits, checks, readable code, and asking before design
decisions. Beyond it, these rules apply:

- The file is the source of truth. The app never changes, repairs, normalizes or reinterprets content handed to it; what
  it shows matches what the file's native app shows. The "Project " prefix applies only to deal names.
- Text a file holds or the model writes is stored, shown and written back as given, edge spaces and tabs included (#1215).
- That covers a model's answer, title, quote, reason, paragraphs, rewording, question wording and merged answer, a left-out line, a firm, a log's name and a file's name (#1215).
- Party names (Submitted by, Responded by) and workstreams match on the app's name comparison key (#262, #1889).
  Stored and displayed values keep their spelling, and a real edit from a file is written exactly as the file gives it.
  A group of workstreams is listed once, under the firm's configured spelling when it has one, else the first in
  collator order, and a group of party names uses its first spelling in collator order, ties by code unit. The
  workstream options list each group once and retain the stored value (#262).
- Firm checklist list names, the person signed in, and a deal's product, sector and technology values match using the
  same name rule; a member's record ID and a list's record ID use its ID part (#262).
- Deciding whether a person changed a value compares it character for character, so a change of capitals or
  accents is saved.
- Responses and cells of kept edits are compared character for character (#1215).
- A file response that differs from a drafted or quoted one only in spacing is stored as the file has it and keeps its origin and sources; other words make it a person's own, with none (#1215).
- A spacing-only edit keeps each citation atom with its preceding word. Changed words carry no active citations.
  History and Undo retain the previous pieces and their source mapping (#1215, #288, #2062).
- A paragraph typed into a finding's detail is trimmed; the model's paragraphs beside it stay as written. A title,
  name or response supplied to a command is trimmed, as are a lookup key, a structural token and the one-line text
  sent in a prompt (#1215).
- Keep friction low, with as few controls and steps as possible.
- A `Co-authored-by` trailer already on `main` does not block work: the attribution check skips those commits by id and refuses every new AI co-author trailer (#877, #1560).
- Every commit a branch adds is authored and committed by the contributor, the Codex relay identity, or GitHub
  (the merge from `main`); the attribution check refuses any other identity.
  A squash merge adds a `Co-authored-by` trailer for each other commit author, and one on `main` cannot be removed.
- A pull request's title and description never carry AI-tool or person attribution. A read-only workflow names
  each offending line and never edits the pull request (#1808).
- Never guess identities.
- The unused references module is removed (#770).
- Deleting a finding or a question requires approval, as do removing a folder and a list swap that turns items off;
  each keeps its Undo.
- Close every gap as soon as it is found; fix confirmed Critical and Major issues rather than stopping to report them.
- Say how an ambiguous instruction is being read. Ask about a product decision before it is built.
- Each thing lives in one place: decisions here; bugs and Build list items (with their designs) as GitHub issues; review notes on pull requests; how the app works in the docs; the detailed contract in code comments and tests; and history in git. There are no Markdown review files or running logs.
- The README covers what the app does and how to build and use it. Developer setup is in `docs/development.md`.
- A batch issue follows the Batch template: each fix is a sub-issue of the batch, listed as a plain bullet with no
  checkbox (#1238).
- The command coverage checks require a typed name and public policy for each listed catalog entry (#1739).
- Each public command has one typed name in one table; a noun works as singular or plural, and a name is at most two
  words. A test fails on a public command without a name, a name used twice, or a longer name (#1739).
- Each command carries an on/off flag for the MCP server in the policy list. A conversation command starts off
  (#1739).
- A write may carry the `rev` a read returned for the record. It is refused as changed elsewhere when the record has
  been written since; left out, the last write wins. A command that cannot compare it refuses it (#1739).
- A raw write that has a public wrapper (`RequestDraft` behind `RequestQuestionDraft`, `AddUnresolved` behind
  `ApplyUnresolved`) stays in-process, and an outside caller can still retry its operation (#1739).
- Permanent IDs key command-line reads and writes. Ambiguous deal names are refused with the matches listed (#1739).
- Decision: Clients of a host share one sign-in session. The command line takes a pasted key through hidden input or
  stdin, never as an argument. Catalog replies, logs, journals, and retained submissions exclude the key (#1739).
- The shipped command-line host uses the configured model service with the shared sign-in. Other builds use the
  stand-in (#1884).
- Command-line deal deletion requires interactive confirmation (#1739).
- Decision: `stop host` drains and releases the local host across catalog wire versions that support `host.stop`.
  With `--restart` it starts the current build or uses a compatible replacement already running. Both forms are
  no-ops when no host is running or a stop is already in progress (#1739). Once the host confirms a stop, the
  command closes its own end of the connection if the host has not closed its end within `timings.hostHello`, so
  the endpoint can be bound again.
- Decision: a connection the host closes before its hello (a host that is ending or still starting), and a new host
  that cannot take the endpoint name while nothing answers on it (Windows keeps a pipe name briefly after its host
  ends), are each tried again for up to `timings.hostHello`, then the endpoint is reported occupied.
- Decision: a command that makes model calls is stoppable: stopping it ends its model calls, frees its busy state and
  keeps finished work. Work belongs to the commands waiting on it: it ends when its last waiting command is stopped
  and goes on while another still waits (#2009).
- Decision: `stop host` fires the host's stopping signal before it waits for replies, effects and background work, so
  commands still connected end and the drain completes (#2009).
- Decision: work no command waits on (fire-and-forget command effects such as question drafts, reassessment and
  key-information look up; indexing; descriptions; a round the app takes over or promised to finish) ends only on
  `stop host`. Draft all's drafts are the one exception: they end with the request that runs the batch. A stopped
  effect writes no failure (#2009).
- Decision: a stopped check leaves its round. A round ends when its last waiting command is stopped: this PC writes
  `left`, writes the round off when no other PC is in it, and a check that waited behind another round withdraws what
  it asked for (#2009).
- Decision: the host ends the same way for `stop host`, SIGTERM, SIGINT, SIGHUP and a fatal error: replies in flight
  finish, then the runtime closes and the endpoint is released.
- Decision: the folder's heartbeat is kept from the moment the host's stop fires until its runtime closes, so
  another PC does not take over work the drain is still finishing.
- Decision: a clean stop exits 0; a fatal error, a second signal or a missed deadline exits 1. A fatal error
  runs the same drain, so a token renewal already sent still saves its token.
- Decision: the drain is bounded by `timings.modelWait` plus `timings.hostStopGrace`; work still running then is
  abandoned and the host's log names the step.
- Decision: a launcher waits `timings.hostStart` plus `timings.hostHello` for a starting host, then sends it
  SIGTERM and, after the same stop wait, SIGKILL. A launcher that finds a host that never
  became ready, past that time, ends it.
- Decision: `timings.hostStart` defaults to five minutes and must exceed twice `timings.modelWait`, so a silent
  service can delay local commands by up to two model waits without ending the host (#1739).
- Decision: each host start writes its output, events and errors to its own `host.<id>.log` in this PC's local folder;
  the files of hosts that are gone are deleted oldest first past `debug.hostLogBytes`.
- Decision: a launcher ends a stuck host only while the host's pid still has the start time the host recorded for
  itself; a pid given to another process since is never signalled.
- Decision: a failure is a stop's only when the connector or wait that saw the stop end its call marks it. A real
  outage or provider failure that lands as the stop fires is kept and logged (#2009).
- Decision: `keep text <target> <text>` saves unsent text on this PC, `texts [target]` reads it in full with whether its
  record changed since, and `discard texts <target>` returns what it discards. Keeping a target again returns the
  earlier text (#1739).
- Decision: `status` lists each notice with its number and action. `dismiss notices <number>` also clears a kept copy
  saved on this PC, and `run notices <intent id>` runs the action once. The host keeps every notice until it is
  dismissed or run (#1739).
- Decision: `edit deals --base <rev>` refuses the edit when the deal changed since it was read, before a receipt is
  issued (#1739).
- Decision: `status` lists each firm checklist list with its layer, name, item count, who brought it in, when, and its
  number of versions, with the totals (#1739).
- Outside access is off by default (#1739).
- Public socket hellos allow 4 KiB before the line feed and have five seconds by default (minimum one) to finish.
  Later incoming public frames allow 48 MiB before the line feed, enough for a 32 MiB staged chunk in base64
  plus its envelope. Whole files have no new limit (#1884).
- Decision: The hello deadline covers only the exchange with the peer; reading the local host key follows it.
- On Linux, an OS-held abstract socket reserves ownership while the host opens or recovers its private
  filesystem socket. Reserving the abstract name can deny startup but does not prove the host's identity (#1739).
  macOS is unsupported.
- An outside caller verifies a fresh host proof against a per-start key in the install home before sending catalog
  input. Only the outside-enabled host that owns the endpoint publishes the key, protected for the local user (#1884).
- Same-PC source reads return local PDFs and page counts, and spreadsheet display text joined to native workbook
  coordinates and formatting. Older workbooks use one XLSX re-export for both text and formatting (#1766).

## Deal screen

These decisions are for the rebuilt deal screen in [deal-screen-design.md](deal-screen-design.md) and are not built yet
(#881). Once built, they replace Deal status wherever it appears and **Keep It** in confirms.
They also replace the deal header, Overview, the Findings page, and **Deals Open On** (Pages and navigation); the
Findings worklist beside the Checklist (Findings, Checklist); Overview's counts (Checklist); and Check again's place and
**Check the N Left Out** (Findings, AI and models).

- A deal shows its conversation on the left and, when opened, one pane on the right. The pane's tabs are Tasks, Diligence, and Q&A, always in that order, followed by any opened finding, document, or task, each with ×.
- The selected tab is 1.5 times as wide as each other tab, and the rest share the bar equally. A hairline separates unselected tabs, the selected tab sits raised, and tabs show no counts. An unselected tab too narrow for its name drops its icon before shortening the word. The Diligence tab uses the Checklist's icon.
- The sidebar folds to its slim rail while the pane is open and comes back when it closes. A sidebar pinned open stays, and the conversation narrows; the pane gives way only to keep the conversation at least 400px wide.
- The checklist is the starting point for diligence, and each item's result is a finding, whether satisfied, flagged,
  a gap, or not settled: the Diligence list and findings are one list, not two. A flagged result is closed on its
  finding (#888).
- A deal has no Deal status. The sidebar lists deals in one list, ordered by when the person last worked on each
  deal, and **Archive Deal** hides one.
- A deal's ⋯ menu offers **Archive Deal**, which asks first in the app's confirm dialog. Archived deals fold under **Archived**; a dot marks an archived deal whose data room changed, with its update line ("4 new files · 11:20 AM"). An archived deal's ⋯ menu offers **Unarchive Deal**.
- The check of the data room against the checklist is called Diligence (**Run Diligence**, the Diligence tab), and the list of running and finished work is called Tasks. The Diligence tab shows the Checklist's own marks and groups.
- Tasks belong to the deal, not to a conversation: they keep running and stay in Tasks when the person switches conversations, and a task's result card stays in the conversation that started it (#875).
- Tasks are grouped as Needs Input, Running, and Completed. Each task is one row: an outline kind icon, its name, its count ("1,284 of 2,148" or "Step 3 of 5"), and, while it runs, a thin bar of the same width on every row. A round × stops it; a finished task opens from a round arrow. There are no time-remaining estimates (elapsed time may show), and an open-ended task's current file shows on hover.
- A task's card in the chat has a fixed width and the same bar, and opens the task with **Open**. A finished task keeps its reply box.
- Work in progress shows a small ring beside words naming the live step, never a spinner alone; on a tab, the ring sits beside the tab's name.
- An opened question sits in a card with its question, response, sources, links, and status, beside the conversation, never covering it. A draft response is marked with a **Draft** badge.
- A source document opens in the pane in reading mode's viewer, with page navigation and zoom. Its page text can be selected, copied, and found. A citation's quote is marked on the cited page only when it matches the page text exactly once; otherwise the page is not marked.
- Ctrl or Cmd F in reading mode opens Find in the open document, searching every page: the match is as a native viewer's find (case ignored, not across a line end), the pill shows "3 of 17", Enter and Shift Enter step through the matches and wrap, the matches are marked on the page and the current one more strongly, and Esc closes only the pill.
- Confirm dialogs say **Cancel**, not **Keep It** (#867).
- The deal's name and counterparty in the breadcrumb are one button that opens **Deal Info**: name, counterparty,
  Structure, Sector, Technology, the folders line with **Edit**, and **Delete Deal**. **Deal Memo** is an icon button
  at the header's right (#888).
- Overview is retired: its counts are the Diligence and Q&A filters, its Documents list is in **Folders**, and
  indexing runs as a task (#888).
- **Run Diligence** sits at the end of the Diligence tab's filter row. Findings that no checklist item raised join
  the Diligence list under Flagged (#888).
- A question asked in a conversation is answered in that conversation, and anything it needs from the person is
  asked there. It appears in Tasks only once the person leaves the conversation while it runs, and stays there under
  Completed once it finishes. Diligence, imports, indexing, Deal Memo, and draft responses always run as tasks (#888).
- Needs Input holds drafts ready to review, items Diligence did not check ("N items not checked", **Run**), and
  questions left running that wait on the person ("Awaiting draft selection", **Answer**). Its buttons share one
  width (#888).
- Working on a deal means sending a message in it, starting a task on it, or changing its records, details, or
  folders. Archived lists deals whose data room changed first, newest change first, then the rest by when they were
  last worked on; a deal's dot and update line clear once it is opened. Archiving is kept on the person's own record
  of the deal (#888).
- Deleting a conversation, once allowed, leaves its tasks running, and its confirm says how many are running (#888).
- Task steps, task notices, and status text are written in a neutral voice, with no first person (#888).

## Deal memory

- Decision: Deal memory is a set of Markdown topic files the model names. The key-information lookup, the check
  (first pass, standard, quick, document finding), the draft read and single-deal chat view and edit them with the
  memory tool's commands (view, create, str_replace, insert, delete, rename), run by the SDK's handler on a directory
  made from the deal's topics, in the same conversation as the request. No memory topic text is placed in a request:
  the model reads topics through the tool's view command (#1739).
- Decision: All-deals chat stages memory read-only under each permanent deal ID and lists the deals as
  `deal id: deal name` in the prompt (#1739).
- Decision: Memory commands in one model turn run in the order issued (#1739). A standalone document read that
  loses its attachment restarts once (#411).
- Decision: A standalone document read retried after a transient failure stages memory with the acknowledged edits
  applied and returns their net changes even if the retry fails.
- Decision: The parties topic records every party and its role as structured Markdown. It is the first part of the
  always-loaded deal context and is included in full in check and draft prompts (#1739).
- Decision: A check item that names no party concerns the target. A document about another party does not satisfy an
  item about the target (#1739).
- Decision: A check shows both its stages the deal's parties and this scope rule. The model labels the party each cited
  place is about. Code decides whose documents count: every target, and nothing is enforced for an item that mentions
  another party. An "ok" whose cited places are all about another party than those becomes a gap whose reason names those documents and their
  parties; the same holds for a finding raised only from such documents. A place the model gave no label at all is
  asked again; a label of none, or off the list, stands (#1739).
- Decision: With the deal parties known, the fast look and the check agent name the documents an "ok" rests on, each
  with the party it is about, so the party check runs on every item and not only on the sampled ones. An "ok" with
  no label is sent to the standard model (#1739).
- Decision: The key-information lookup searches the deal's documents like a checklist item (for the sponsor, the
  parties and the deal details) and fills the deal parties file from what it finds (#1739).
- Decision: A party is one line in the parties topic, found by its name (capitals and accents ignored, spaces count).
  All its roles are on that line, written "Sponsor / Buyer"; the check reads each role. A role the key-information
  lookup finds for a listed party joins its line with the source and nothing written is removed (#1739).
- Decision: A run's changed topics, and only those, are applied to the deal's current memory in one write; a topic the
  run did not change keeps a person's edit made meanwhile. The parties topic is not a memory file: parties come back in
  the lookup's reply and are applied as before. A run may replace or remove a topic a person wrote, and one `undo`
  restores all the run's changes (#1739).
- Decision: Each draft reply saves its accepted memory in the same write, including recovered and failed replies.
  Draft All offers one memory Undo for its batch (#1739).
- Decision: Once a deal is added, the app gets to work by itself: it looks up the key information and then runs the
  check, so the person sees one flow. The CLI keeps them as separate commands (#1739).
- Decision: The lookup and the first check run by default after documents are indexed, including documents the folder
  watch finds. `--auto-run=false` skips them for one run, like the CLI's other `--flag=false` switches. A later run that
  finds documents owes them again. `status` shows a skipped run as declined until a lookup or a check runs (#1739).
- Decision: At host start, every ready deal that is not declined owes the lookup and the first check, so a run the app
  was closed in the middle of is finished. An import switched off stays off (#1739).

## Deal memory notes

- Decision: A deal's memory replaces a separate fact record; the app keeps no second list of deal facts.
- Decision: The app holds no side information; a deal records its parties and their roles in its deal memory.
- Decided: a note has no Reviewed mark.
- Decided: a section removed from the deal details that a later document states again comes back as a new section.

## Built, awaiting confirmation

These decisions are built and wait to be confirmed:

- Once two PCs' imports of one list have synced, the second PC's Undo of its import is refused.
- The recovered copy of a deal deleted elsewhere is built, including who sees it, what it holds, and its notice's wording (#220).
- Reports from different periods, separate instruments and documents for different parties stay independent.
  Revisions of the same report can group on verified evidence. The sweep considers each current report (#432, #2098).
- Issues lists and advisor reports are read in full, joining every workbook range for direct reads (#1026, #2248).
  Each issues-list point retains its exact words, spacing and line breaks (#1059). Each report issue cites its place.
- Decision: A finding made from an issues-list point has a short title the model writes and a body of the point's exact
  words. The title is stored as the model gave it, and every point gets one.
- A document's word index and a search no longer drop a word or number for its length, and a Word file is indexed from
  its body and all its header, footer, footnote and endnote parts (#1025).
- Decision: Direct Office reads match XML namespace URIs. Slide units follow presentation order, with unlisted slides
  after those listed; an unlisted slide is any part the content types declare as a slide, at any path, or named
  `slideN.xml`. Linked chart labels and SmartArt text stay with their owning slide or Word body (#426, #430).
- A document's most-used words split text as the word index does and drop no word, letter or number
  for its length (#1147).
- A text or CSV file is decoded by its byte-order mark (UTF-8 or UTF-16); with none, as UTF-8, else Windows-1252.
  A plain-text list (.txt, .text, .md) is read the same way (#382).
- The check summary reports the checklist's size (`checklistItems`) apart from the items and findings the round went
  over (`itemsInRound`, `findingsInRound`); an item that has a finding is checked through that finding.
