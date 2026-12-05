# Decisions

This file lists the product decisions and standing rules in force. Each entry is one or two lines and cites the issue or pull request that holds its background; an entry that cites neither predates this file. [architecture.md](architecture.md) describes how the app does each thing, [design.md](design.md) describes how it looks, and the code and tests are the detailed specification.

To change a decision, replace its line; don't add history. See "Documentation and decisions" in [CLAUDE.md](../CLAUDE.md).

Many entries refer to the control file, `src/control.ts`, where a deployment sets the app's name, model service, and settings.

## Look and feel

- The app is glass, not flat, and every mock-up starts from glass. There is no generic AI look and there are no thin full-height lines on a left edge.
- The app uses one typeface, the computer's own interface font (Segoe UI on Windows), and sets headings apart by weight. It never uses Inter, Geist, or a display serif; the check is in design.md, under Type.
- Popups (dialogs, menus, popovers, search results, and the connection card) are glass, a little denser than the panes, over a backdrop. Behind a dialog the page is dimmed and blurred; behind a menu it is left as it is. The recipe is in design.md, under Popup glass.
- A click on the backdrop closes a menu but never a dialog. Search results and hover popups don't dim the page; the
  connection bar and tooltips stay solid; notices use popup glass.
- The app has dark and light themes. Every color is derived from three base colors in the control file (`colors.neutral`, `colors.accent`, and `colors.red`) and written nowhere else; icons use the text color. There is no amber, no green, and no separate AI blue, and the build stops when text would fall below WCAG AA contrast.
- Both themes are black and white: the accent is a gray of the neutral, light in dark and graphite in light. `colors.accent` colors only the highlight and mark on a document page (#873).
- Supported window sizes run from 1024×640 to 1536×864. Phone-sized windows and 400% zoom layouts are out of scope; ultrawide monitors are to be considered later, once everything else is settled (#5).
- There is no all-capitals text. Labels, column heads, buttons, menu items, value capsules, and dialog titles that aren't questions use Apple's title style; sentences, tooltips, body text, and meta lines stay in sentence case (see design.md, under Type).
- A heading has one row of controls under it, never two. A header that runs short of space drops words first, then turns buttons into icons.
- Controls that are clicked repeatedly keep a fixed width and position. Icon buttons sit centered with no padding; small ones are 28×28.
- Home's ask box, a deal page's ask box, and a conversation's composer are one composer, with the same sizes and controls, **Attach** included. It grows to seven full lines and then scrolls; the conversation ends 34px above it, and what was in view stays in view.
- In reading mode, the pane and composer use 22px glass. The thread keeps its place from the end when the composer
  resizes, and the pane shadow fades into the surrounding gaps (#437, #438, #442).
- Dropdown menus are sorted A to Z as a person reads them, with "No…", "None", and "— not in file —" last, and "All …" or an unset prompt first. Menus with an order of their own (statuses, priority, Deal status, model tiers, and a file's sheets and columns) keep that order, as do lists that aren't dropdowns.
- Everything works by keyboard alone. Escape closes; focus returns to whatever opened a dialog; Ctrl Z does what the visible notice's **Undo** does.
- There is no explainer or helper text on screen; explanations go in tooltips.
- Screen text never names a vendor. The service is called "Intelligence" (`names.service`) and model-written text is marked "AI" (`names.aiContent`); both names come from the control file.

## Pages and navigation

- Home is the ask composer alone ("Ask across your deals…"), with no deal list, count, or dashboard cards.
- The sidebar lists deals only, grouped by Deal status (Live, Monitoring, Pitch, and Closed; the Pitch group is headed "Pitches"). Groups fold and stay folded, and a group appears once it has a deal.
- Search is one field in the sidebar (Ctrl K). Its results are grouped as Deals, Findings, Checklist Items, Questions, and Documents, and an item opens on its deal's Checklist (#2).
- A Search question keeps the current deal's Q&A filters. From Home or a different deal it opens with All (#497).
- Choosing an open Checklist item in Search reveals its row again (#496).
- Keyboard selection in Search moves focus to the opened question or Checklist row (#498).
  When a question closes and its row is hidden by the active filter, focus returns to the Q&A filters.
- Search shows “No matches.” once it finishes reading My Deals and finds no results (#491).
- Search keeps the highlighted result when more records arrive, while that result is still listed (#501).
- A deal's pages are Overview, Findings, Checklist, and Q&A; **Settings** → **Deals Open On** picks which page opens first (Overview by default). No new tabs are added.
- The deal header holds Deal status and one ⋯ menu with **Check Again** (showing "Last checked [date]"),
  **Rename**, and, set apart, **Delete Deal…**.
- **Rename** saves the deal name only on Enter or leaving the box, with an edit field's save outcome; a name typed
  while its save is out stays kept, and Enter or leaving the box then sends it once the save lands (#1204).
- The counterparty sits alone at the top right of every deal page. Structure, Sector, and Technology appear on Overview only.
- Overview shows Findings, Checklist, and Q&A side by side. Each has a heading with "N in all" and one bar in up to three parts (open in red, in progress in the accent color, and done in gray), each part named on a leader line. Below them are Gaps in the Documents and Documents. There is no AI summary and there are no big numbers.
- Each heading and figure on Overview opens its page filtered to what it counts. The open part of the Checklist bar is "to resolve" (flagged items, gaps, and "finding deleted"); "not settled" is shown separately. Words that don't fit move to the part's hover text.
- Documents on Overview shows each folder's "N of M read" and up to two deals, shown as "Also in Project X", that hold most of this deal's documents.
- The Findings page has **New Finding** as its one button and a ⋯ menu with **Import…** and **Deleted…**.
  Its filter menu holds Workstream and Reviewed. The list does not mark who raised a finding. It is grouped by
  workstream (A to Z, with "No workstream" last), with open findings marked "May be out of date" first in each group.
- Finding and question pages use the slim rail (the sidebar folded to icons) and the queue strip.
- "Project " is added in front of a deal name that lacks it. A name that starts with that word in any capitalization,
  followed by anything other than a letter, accent, or digit, has the word rewritten as "Project" and the rest kept as
  typed; misspellings are not corrected. A deal's name keeps its spaces as typed; only the spaces at its ends go.
- Looking up a deal by a typed name, including a typed chat reference, ignores how many spaces lie between words.
- The chat's deal pointer (#1054) and renames compare the exact deal name.
- Deleting a deal asks for its name typed exactly, including every character, capital, accent and space.
- The app's name rule (#262) trims edge spaces, ignores capitals and accents, and counts inner spaces.
- Two deals are twins when their names match under that rule. A new deal is a duplicate by name and counterparty
  when both its name and its non-blank counterparty match the corresponding fields of an existing deal under that rule.
- Labels tell twins apart by counterparty, then by creation date, in the sidebar, Add Deal, search, and the
  confirmations and notices that name a deal, as "Project Kestrel (Wingtip)" (#27).
- Search and the sidebar keep the distinguishing words in shortened counterparty labels (#492).
  An ellipsis marks a shortened suffix after those words (#791).
  Search keeps the meaningful name after “Project” and the full question number or page range (#495).
- Search ellipsizes an oversized single counterparty word (#494) and keeps the start of right-to-left deal names (#490).
- Search uses the usual separator spacing after an ellipsized single-word counterparty (#790).
- The New Deal form has Name and Counterparty; Structure, Sector, and Technology pick lists; and Folders. × closes it, and there is no Cancel. **Create** stays unavailable until there is a name.
- A new deal gets the "Is this Project X?" warning when its folders hold a team deal's data room or when its name
  and non-blank counterparty both match that deal. Both fields use the app's name rule (#262): the en-US base collator
  compares NFKC text after trimming edge spaces. Capitals and accents are ignored, and inner spaces count.
  **Create Anyway** proceeds with the new deal.
- The folders hold a deal's data room when every document of the deal has a file among them with the same name (in any case) and size, and the smallest of those files is identical by content. Files attached in the app are not counted. (#1018)
- Each deal has a Deleted list for findings and questions, showing who deleted each and when, with **Restore**. A deleted record reached by a link says so and offers **Restore**; a question being typed on a deleted finding's page stays there, with **Log Question** off (#340). A deleted question's number is never reused. An imported issues list can be removed from the Deleted list. **Remove** asks first, naming the findings it deletes, the marks it takes off, and the findings it keeps; the removal applies only to that list as approved, so any change to the deal's findings or marks since refuses it and asks again (#410).
- Notices stack, up to three at the top of the page, for 8 seconds each (paused on hover or focus), each with its own **Undo**, and only on the PC that acted.
- Unseen changes that another PC made to a deal deleted elsewhere are kept on that PC as "Project X (recovered)", with a notice that stays until closed and says who deleted the original; keeping or deleting the copy is that person's call. Details still open are in GitHub Issues.
- A record changed on two PCs, or deleted on one and changed on another, shows design B: the person picks a version, then confirms, and until then the record takes no edits. One record in two versions never blocks the others.
- A finding put back from Deleted on two PCs from the same deletion, then changed or deleted on one, stays as that PC has it, with nothing to choose (#401).
- A question's draft never conflicts with a person's change on another PC; both are kept. Two crossing drafts, or a delete alongside a draft, still require a choice.
- Settings (720px wide) has Account, Appearance, Deals Open On, Checklist, Default Model, and Keyboard, plus, in the desktop app, the Punchlist folder and Intelligence sign-in, with the app's version in the header. There is no Firm field, because the firm's name comes from the control file, and there are no job titles.
- Each thing has one name: "counterparty"; "finding" (not "issue"); "Deal status"; "Changed elsewhere", with **Keep Mine** and **Take Theirs**; "Q&A" for the page and "Q&A log" for the spreadsheet; "Remove" to take something off a list and "Delete" for a record; and "Data room" and "Folders". The app says **Retry Now** where it already retries and **Retry** elsewhere. An interrupted or undone action is named by its button. "Blocker" simply means something flagged. The duplicate confirmation says **Create Anyway**.
- To add deals, the sidebar's + opens **Add Deal**, whose button is **New Deal**; each deal listed there offers **Add** (tooltip "Add to my deals") or shows "In your deals". A sidebar deal's ⋯ menu offers **Remove from My Deals**, which asks first and has **Undo**.

## Q&A

- Every question follows one path: answer it from what the firm already has, then send what can't be resolved to the counterparty. A question created in the app is submitted by the firm.
- An open question appears in a panel at the top of the Q&A page, above the full table (design G).
- The panel header shows the number, the status, and the details as plain gray words with their icons, followed by the position, previous and next, **Delete**, **Discuss**, and **Close**, so that Delete is never next to Close. Details that don't fit go onto lines below it, at every window size.
- The Question and Response labels are gray, so the text under each is read first; each column's text sits under its own label.
- While the response is empty, a waiting draft stands in its place, labeled "Draft Response"; beside a response or typed text, the draft appears under the box.
- The table has no Draft column; when there is no response, a draft appears in the Response cell after the AI mark.
- Responded By and its date appear beside the Response label when filled, and only on hover or focus when empty.
- Changes from the Q&A log are marked in the row with Changed, Two Versions, and **Resolve**. While any such rows exist, Changed and Two Versions are also filters. A row in two versions has a 3px stripe, and its Response cell says only "Two versions". A changed cell shows the log's icon, with the old value in its tooltip, until the question is opened (option A).
- **Resolve** shows the app's version and the log's version side by side, with **Keep Selected** and **Merge Both Versions** (which writes an AI draft; **Draft Again** redoes it). A choice belongs to its own question. The app's version, if not kept, goes to Deleted; the log's version stays in the archived file.
- A merged response typed or edited in **Resolve** whose question is resolved elsewhere moves to the question's response box, unsaved and marked Changed elsewhere, until **Keep Mine** or **Take Theirs**. Unsaved text already in the box stays first, with the merge after it; there is no dialog to choose between them. An untouched AI merge is dropped (#939).
- The workstream filter is a filter button that opens the app's own menu: "All workstreams", the workstreams from A to Z, and "No workstream".
- The table shows two lines of each response. **More** picks the columns shown (Responded By and Response Date start hidden), which never changes what Export or the log carries. Status is left out while every row shown has the same status. The page returns as it was left, per deal.
- Scrolling down tucks the deal's header row away, and scrolling up brings it back. Column heads stay in place (#593).
- Priority is hidden when empty. Every editable value is a glass capsule; the specification is in design.md, under Editable values.
- A partly typed date stays in its field, marked "Not saved: Enter a real date", and is never saved; it is discarded when the question closes or the app restarts.
- **Discuss** opens the conversation; "Q&A" in the breadcrumb returns to the page with the same question open.
- A draft's card has **Check**, which asks the AI whether the answer addresses the question and replies "Answers it.", "Partly answers it.", or "Doesn't answer it.", with its reason. **Check**, **Use as Response**, and ✕ sit at the card's bottom right.
- A ready draft has one action, **Use as Response**, which marks the question Answered (or leaves it Closed if it was closed in the meantime). Closing a question never discards a draft, and a typed response stays as typed.
- A draft that can't be saved is retried `limits.replyTries` times (default 5) with backoff (`timings.replyRetryFirst`, doubling up to `timings.replyRetryMax`), then shows as failed, with its text kept for **Retry** (#22).
- **Draft from Documents** is offered on any open question without a draft; when it would replace typed text, it asks for confirmation on the button and offers **Undo**. **Draft All** drafts only questions with no response. An accepted draft records the firm as the responder.
- A used draft, or a response taken from a conversation, keeps its label and sources only until a person changes its words.
- Drafting quotes, word for word and with credit, a response already given to the same question, then adds what the documents say. Whether a question was already asked is decided only when a response is drafted: a model searches the Q&A log with its own query, among questions marked Answered or Closed that have a response (**Already Asked?** is a separate first screen), and no check runs in the background (#1571). The model sees earlier responses and questions only by their permanent ids, never their numbers, so a calendar quarter such as Q3 2027 stays in a draft, and a sentence naming an earlier response's id is dropped with the source only it cited (#286, #1105).
- A typed response, or one taken from a conversation, doesn't change the status; a person marks the question Answered.
- Emptying a response is announced in a notice with **Undo**.
- A response on a question linked to a finding marks that finding; a response on an unlinked question is checked once against the open findings.
- Import finds the table and its columns by the app's own rules and asks the model only when no question column is
  found. Nothing is imported until the person clicks **Import**, and the whole import is one Undo. The form reports
  a failed import and retries its saved choices. **Retry** on an interrupted import reopens that form. Starting
  over or replacing the file retires unfinished actions before clearing the kept choices. The question and log
  entries stay linked to the kept import until the PC confirms completion or removal (#270).
- Q&A and checklist imports keep an unused heading row as typed and mark it “Not used.” The preview stays on the
  last accepted table until another sheet or heading row is read (#380). Accepted Q&A matches stay with that sheet
  when its heading row is read again. Reading another file or sheet clears those matches (#1210).
- **Undo Last Import…** in the Q&A page's ⋯ menu takes back this PC's last import after a confirmation, with no Undo after it, and leaves alone questions changed since the import.
- A responder column is read as the response's author.
- On import, real date cells are read as dates and plain numbers are not. An ambiguous date is settled by the row's other date, its neighbors, and the rule that no date is in the future; otherwise it is left blank and listed.
- Q&A import keeps non-blank Number, Priority, Status, Received, and Responded cells verbatim. It keeps a sender cell
  when it names no one and differs from the question's sender (#1779).
- The CLI preview lists changes to retained cells apart from its field changes. It quotes headings and values if the
  plain summaries match (#1779).
- Export and Update Q&A Log use the question's own fields (#1779).
- A later import replaces a retained mapped cell with its new text and leaves it alone when blank or unmapped.
  It clears a retained sender cell when the incoming value names someone or matches the stored sender (#1779).
- Q&A import keeps non-blank unmapped cells with their headings verbatim, in file order. A row with such cells
  replaces the retained columns, even if only their order changes. A row with none leaves them alone (#1779).
- An import operation keeps rows skipped for having no question text, with their line numbers and non-blank cells.
  An import that records no operation keeps skipped rows only in its unread entries. A heading-less cell keeps an empty
  heading on the operation and uses its one-based column position in the unread entries (#1779).
- Number, Priority, Status, Received, Responded, and Response origin cells that repeat the question's export values
  never count as changes on their own. Replacing a different retained value with an export value counts as a change.
  The import keeps them when it creates, restores, or otherwise changes the question (#1779).
- Marking imported questions that have a response as Answered is optional and off by default.
- Q&A import, its preview, and Update Q&A Log find each row’s question by number, exact text and matching sender, then
  by exact text and matching sender (Submitted by, under the name rule below). A blank sender matches any sender, the
  same sender first. A matched deleted question
  is restored. Update Q&A Log also checks the last sender it wrote. Counts and field changes come from the import plan
  (#1080). For unmatched rows, the preview can suggest a question with the same words after setting aside capitals,
  spacing and punctuation. Suggestions apply only when accepted. An unmatched row becomes a new question.
- New imported questions take the next main-log numbers in file order, after every live and deleted number (#1770).
- A row's number is preferred, as in an XLOOKUP, and rows the number does not settle match in file order. A lender
  file's own numbers can differ from the log's, so a row with a number matches the question of the same words and sender that holds it (#1770).
- A question number is read one way, by the import and by Update Q&A Log: digits with an optional prefix and a closing
  dot or parenthesis, such as 4, Q4, #004, A-4 and 4. (#1770).
- A Q&A import has one behavior: update what matches and add the rest. The command line and MCP get the same full
  preview as the window, one list at a time and a page at a time: every row with its outcome (updated with each field
  from and to, unchanged, restored, new with the number it takes, or unmatched with its suggested question) and the rows
  skipped, dates not read and values not known. Applying returns one confirmation and runs only when approved;
  canceling, or a confirmation that is out of date, writes nothing. Undo Last Import and Close Settled Questions work the
  same way (#1771, #1772, #1773, #1774, #1775).
- The same list imported on two PCs makes one set of questions, with IDs derived from the deal, number, the party in
  lowercase with Latin and Greek accents removed, and wording, so capitals and accents never make a duplicate and two
  parties that do not match never share an ID (#262).
- Two questions with the same number are both kept and marked; a person renumbers one. Undo, Restore, and a kept
  version's Restore bring a deleted question back under its own number, even when another question holds it (#13, #116).
- Export has no finding or link columns and always carries every column of the log.
- Excel's cell limit (32,767 characters) is the most any one text can hold. At the limit a text box's outline turns red, typing stops, and its tooltip says why; text a model writes is asked to stay within 90% of that limit (`limits.textShare`), and text that runs longer is sent back for a shorter version, never cut.
- No person in the app is named in a prompt, export, spreadsheet, or the memo.
  An accepted AI draft exports as "AI draft, accepted on" a UTC date. Findings export Raised and Reviewed on as UTC
  dates and omit the reviewer. Who responded from outside the firm is kept. (#1779)
- Each deal has one consolidated Q&A log, in the team's own folder and format; the app keeps no copy and never gates it. One file is one deal's Q&A log: a file another deal already uses as its log can't be imported into a second deal (#38).
- An import can make a spreadsheet the deal's log ("Make this the deal's Q&A log", checked for a file with two or more parties). If there is no log, the first update creates one in the app's layout, in a folder a person picks. A later party's file only adds and updates questions and is never written to.
- Updates add no columns and never write to a formula cell. To reply to one party, pass `from` to `ExportQuestions`.
- A linked Q&A log follows the exact selected headings when columns move. A selected unnamed column needs a heading
  and review in Import Q&A Log before Update Q&A Log writes to the file. Update Q&A Log also asks for review if a saved
  heading is missing or a moved heading cannot be identified. Retained cells in unnamed columns stay in the archive (#282).
- **Update Q&A Log** brings every column up to date and first saves the old version to the folder's archive; it never deletes anything else. A log open elsewhere is retried every `timings.logRetryEvery` (default 30 seconds), `limits.logRetries` times (default 40, 20 minutes); the notice names who has it open only when the lock file does.
- An edit made in the log wins over the app's value, exactly as written. Party names and workstreams use the name
  rule (#262). Every other cell is compared character for character as the file holds it, so a "?" stays a "?".
  Each format keeps its own storage, including line breaks and Excel's "_xHHHH_" control characters (#1149).
  Matching a row to a question only picks its row and never changes text. Where both changed, two versions are kept.
- A Q&A log cell is written exactly as given, in every format; a CSV cell that starts with =, +, - or @ gets no added character (#1107).
- An edit saved to the log just before an update moved the log is merged in. Where its row is unclear, the person places it, and what can't be merged stays in the archive. "Not fully merged" comes first in the notice, which stays until dismissed.

## Findings

- Findings have no codes and are named by title everywhere; no id is ever cited.
- A finding's page has Reviewed, status, edit, and delete in fixed places, and no suggested questions under it.
- An open finding that the documents may have overtaken is marked "May be out of date",
  with its reason and **Update from Documents**.
- The app may update its own AI-written content when documents change, and keeps the earlier text. A person decides
  anything that resolves or closes a record, and anything that changes a person's own edits or reviews.
- Attaching a document to a finding already marked "May be out of date" for another reason than a response keeps that reason (#327).
- An update that replaces the finding's words clears Reviewed and keeps the earlier text under "Previous version".
- There is no separate "look again" button: new documents, Check again, or the finding's conversation do that.
- A finding's stripe is red while the finding is open and gray once it is closed, whoever raised it; it is not colored by severity.
- A closed finding that new documents call into question gets a dot and **Reopen**. There is no Keep closed and no bulk action.
- The first pass (a deal's first check against the checklist) raises a finding on one citation that opens; an item raises at most one finding.
- A check matches a problem to a finding by its checklist item, never by its title; a reworded item is a new item.
- Every issue that an outside advisor raises in a report in the data room is a finding, whether or not a checklist item covers it. An information memorandum is not swept for issues, and a note on the limits of the advisor's own work is not an issue.
- An outside advisor's report is vetted work and one of the first places to look for an issue or a question, in checks, rechecks, chat, Q&A drafts, and the memo. It is a basis for the app's own work, neither settled nor weighed above the documents themselves. Where the documents it covers are in the data room, it is checked against them; a document an advisor reviewed that is not in the data room is not a gap or a finding on its own.
- Title, workstream, and detail stay editable; a finding has no next step. The fast model fills in the
  workstream from the firm's list only, or leaves it blank.
- The workstreams are Technical, Legal, Commercial, Financial, Structure, Insurance, Tax, Regulatory & permits, Real estate, HR & benefits, IT & cyber, Antitrust & FDI, Compliance, and Environmental & social. A firm can set its own in `firm.workstreams`, and a record keeps a workstream that was taken off the list.
- An issues list (PDF, Word, or email) imports into Findings. It can also be pasted as text (#1229).
  Each point joins an existing finding it repeats, or becomes a new finding titled with the point's own words;
  points are compared with open and closed findings and shown under **Already Raised** (each with **Keep separate**) and
  **New Findings** before **Import**.
- A finding's page shows the checklist item that raised it, the questions asked about the finding or its item, and **Ask the Counterparty** while the finding is open and its item is turned on. The question is linked to both and takes the finding's workstream (#2).
- A file attached on a finding goes with the next message only, and joins the finding's sources through **Add to Sources**.
- Every source of a finding is within reach, listed by document with its places. A hover lists up to four documents, each with the quote of its first citation as a three-line excerpt; a longer list opens under the detail (flow A).

## Checklist

- Overview and Checklist count turned-off and not-yet-checked items the same way through one selector (#830).
- An abandoned first pass over fewer documents than the deal now holds is finished like any left round,
  not started afresh.
- The master checklist has four layers: general, structure, sector, and technology. There is always a general list.
- The app ships with default checklists (#1754).
- The Checklist page is a list grouped by list, section, and subsection, with the open item in a pane beside it and a
  filter for each status. The filters sit on the line of the list's first heading, with no label beside them; the
  seldom-used ones move into a menu when the row runs short of space.
- With no lists, the **Firm’s Checklist** dialog shows one 160px drop area, "Drop a checklist here, or choose a file…"; an import under way reopens as it was left.
- A deal has no "Add an item": the checklist stays based on the master checklist.
- **Turn Off Item** is in an item's ⋯ menu; a turned-off item stays in place, dimmed.
- Paste a checklist or import a clearly laid-out Word, RTF, OpenDocument text (`.odt`), or plain text file (#1393, #118).
  The model reads it, every line is accounted for, and lines left out are listed with a checkbox to bring them in.
  A line brought in comes in exactly as written, its bullet or number included. The app keeps every item's wording
  as written and stores every line the model reads with its edge spaces and tabs. Here accuracy comes
  before cost: the standard model reads the whole list in one call and names each line's kind by a handle that no line's
  own text can be taken for, and for a table the columns that hold the item, section and subsection, and the headings
  of section and subsection rows, and the thorough model retries lines it couldn't place, by the first reading's
  columns. Only a line the app built from cells (a table's rows, a paste's tab-separated lines) is read as a row of
  cells; any other line is text and is never split or altered, even where it holds " | " or a backslash. A list
  the service refuses as too long, or answers with a reply cut off, is read in halves, down to one line (#1227).
- A spreadsheet row brought in keeps every cell, separated by tabs, as a spreadsheet copies a row (#1061).
- Findings is the worklist and the Checklist is the coverage record; nothing is opened or closed on the Checklist.
- An opened gap says what is needed and which documents were read, naming any that couldn't be read.
- A document opened from the Checklist opens in reading mode and returns to the same item.
- A "Satisfied" result should cite a source that opens. A result the model can't place should be left not settled,
  as should one whose documents have all left the deal. A check's unanswered item is a gap instead (see the check
  loop under AI and models).
- The caller sets whether a check is a quick look, so a full check asks for a citation whatever the tier models are
  (#43).
- Code checks that every sentence of a cited answer has a citation with a document, a page or cell, and a quote,
  or is labelled `[absent]`.
- Word (.docx, .docm, .doc, .rtf) quotes are matched word for word against the file's own text. The converter supplies
  .doc and .rtf text. These formats are confirm-only. A match confirms the quote and a miss leaves it untouched.
  The control-file switch `quotes.wordText` can use the shown page instead. Spreadsheet quotes match against the
  cell (#1743).
- PDF and PowerPoint citations require a quote and an existing page. Their quotes are never matched because both
  use PDF text extraction.
- A blackline reading requires a quote. A missing quote is marked unconfirmed, and a present quote is exempt
  from matching.
- A reply that fails these checks goes through the existing send-back. If it still fails, its text is kept and
  the source is marked unconfirmed.
- A correction keeps each paragraph, including search and folder helper passages, and each item, including written,
  covered, and still-raised report issues, with its placed citations. This includes a draft's own paragraphs and
  checklist items in both check paths. Otherwise the readable reply is kept and its failing sources are flagged (#1743).
- A question can be linked to a checklist item, and **Add All Unresolved to Q&A…** offers one for each gap or open finding that has none. Closing settled questions is offered (**Close This Question**) but never done by the app (#2).
- An item that is no longer in the current master checklist lists gets an icon, for information only (#2).
- Linking the Checklist, Findings, and Q&A follows docs/linking-design.md, which covers only what is not yet built (#2). The next step is letting a person mark a gap resolved, with its source and with Undo. The rest waits until it is requested.
- Each list in the master checklist is its own shared record. Bringing a list in adds its items to every deal that uses it and is not marked Closed. A deal's items are append-only; swapping a list asks first when items would be turned off.
- The Wording heading checkbox selects or clears every available suggestion, and each row keeps its own checkbox (#377).
- A rewording accepted when a list was brought in is offered again for that list. Remapping sections keeps the review's
  choices for the same rows. Import asks for a fresh review if the destination items or General wording used for a
  checked removal changed. Refresh and Retry keep choices for the same rows when their offered wording or duplicate
  matches still apply. This includes the exact General wording. A new file, paste, or sheet starts
  a new review. While General is in two versions, duplicate checks use only items both versions hold (#56).
- **Choose Columns** preselects a column only when its heading is a known name; otherwise the person picks it (#1018).
- In an open checklist import, a review that needs the model waits for a pending review request. The Duplicates line
  and footer show the latest retry failure, and a partial check keeps its pairs and checked removals (#378).
- **Add All Unresolved to Q&A…** keeps a chosen link with its exact question and point, and writes it only if both are unchanged at commit (#88).
- **Add All Unresolved to Q&A…** offers an open question under **Already Asked?** for a gap or open finding only when
  it passes two steps (#1218). First, a cheap screen by keyword matching with the search index's own words (numbers
  and short words such as DSCR, EPC, and O&M count; its filler words are left out and plurals are folded): a point's confidence is the
  share of its words (its wording and what it needs) that the open question naming most of them names, reached when
  shared x 100 is at least `limits.askedCutoff` x the point's words (default 80; whole percent from 0, which checks
  every point that shares a word with a question, to 100, only a point whose words a question names all of); ties go
  to the lower question number. A question is a candidate for one point only, the one with the larger share. A point
  of one or two words fully named is checked like any other: there is no minimum word count. Second, only then,
  the model is asked for all such pairs, in calls sized to its limits, whether the question already asks for what the
  point lacks. A pair it does not confirm, or a service that cannot check, makes no offer and the point is asked as a
  new question. A person ticks each offer; nothing is linked automatically. A link a person approved is kept (#88).
  The duplicate check proper is made when an answer is drafted: a model searches the Q&A log for earlier questions that
  already ask the same (#1571).
- **Add All Unresolved to Q&A…** sizes its calls to the model's limits and retries quietly; whatever still fails is offered for Retry.

## Conversations

- Home asks “What would you like to know?” and shows example questions in its composer (#654).
- No conversation shows sample questions above its composer.
- Each question asked from an ask box starts a new conversation; follow-ups continue it.
- The composer takes no typed-word commands: everything typed is asked of the AI. A one-line box that starts with "/" offers `/add-unresolved` (**Add All Unresolved to Q&A…**), `/log-question` (**Log Question**), and `/new-deal` (**New Deal…**), the first two on a deal, and what follows the "/" narrows them. The AI can offer one of them, or opening a deal's page, as a button under its answer; nothing runs until a person presses it (#1054).
- Every chat shows AI text the same way: a finding's or question's text at the answer's size, with its sources as the answer's chips above it. The send button is a paper airplane pointing to the top right. Screen text says "AI", never "the model".
- A deal page's ask box is the conversation composer in place: it is one line at rest and pushes the page down when used (option A).
- **Past Conversations** in every composer opens a searchable list, set to This Deal or All Deals.
- Typed searches over a list (Past Conversations, Find a deal, the list pickers, the Q&A filter, the queue strip's search, the question finder, and the slash-command menu) match the start of words: every typed word must start a word of the text, in any order, so "contrac" finds "contract" and "cat" does not find "location".
- A **Log Question** that can't be saved goes back at the head of its box with the chip on, ahead of anything typed while it was saving, with a blank line between; sending the box then logs that question alone and leaves the rest in the box. One the app keeps to retry stays with **Retry** instead (#955).
- There is no Conversations tab.
- One run of the chat agent in a chat, or of the check agent on a batch of items, takes up to `limits.chatTurns`
  (default 25) turns, and one search run in a chat up to `limits.searchCalls` (default 15) calls. Both are settings in the control
  file (`src/control.ts`). The turn cap and the stop after the same call fails twice are the only stops on a check's calls; its cost per
  deal is not otherwise bounded (#1066).
  `limits.chatTurns` is at least 2, so that a run can use a tool and then answer (#1498).
- The tool loop stops after the same tool call fails twice (#1663).
- Conversations are kept per person in the shared folder and follow the person between PCs. In the app, each person sees only their own; the files are readable by anyone with access to the folder, and no encryption is planned.
- Answers cite sources sentence by sentence with a dotted underline, without numbered markers (#636). While a finding is being edited, each citation shows as a tag of at most 30 characters, the tag's display width, after its sentence (#636). An answer can become a finding, a question, or a response.
- Cited phrases show the pointer cursor when they open a source. Hover-only citations keep the default cursor (#440).
- Source chips keep the cited location and tags whole. The name shortens to fit and appears in full on hover (#441).
- Chat is an agent with search, read, folder, and brief tools, and in a deal's own conversation an add-questions tool. Its answer may offer one action, which the app checks against the deals and the conversation before it shows the button, and checks that its deal still exists when it is pressed. A deal the answer names must be in the person's own list, by its exact name, which no other deal there has (#1054). The brief tool catches up on a deal with the deal brief, the AI paragraphs on its open findings, asked for two and all kept as written (#1017, #1222). A folder read always covers the whole folder; reading more than `limits.folderDocs` documents asks first, and **Stop** answers from what was found. Decided, not built yet: opening a folder shows only its direct contents (see the check loop under AI and models).
  Folder results count unavailable files once across batches and fit retry paths alongside compact citations.
  Excerpts use remaining room and keep the selected locations. The same folder and query retry unread files (#480, #1430).
- Questions a person pastes into a deal's conversation are added to its Q&A log by a tool call the AI makes, with no button and no dialog. The AI only proposes the texts; code takes a text only if it is exactly in a message the person wrote in that conversation, once for each time they wrote it, and adds what it took when the answer is done, as one import (matched like the Q&A log import) with one **Undo**. The tool's result tells the AI what was taken, which entries were refused, how many already match a question in the log, and what of the paste is not yet in any question; a paste larger than one run carries on when the person says to continue. A question added this way has no sender and takes the next free number. Adding needs no indexed documents; in a deal with none, the AI is told so and says so only if the question needs documents.
- While chat works, it shows "Researching" with the full trace; once it has answered, it shows "Researched · N steps · N of M documents searched · time", never "read" (option D). An answer with no steps shows no research label (#1498).
- Tool calls run inline by default; the hybrid and native modes are set by `models.toolCalls`.
- From the first chat turn, the model uses the conversation to decide whether to search and what terms to use (#1498).
- Chat pages document rankings by `limits.docsPerCall` (#1823).
- Chat returns whole findings and Q&A records in BM25 pages up to `limits.searchPage` and half the kept conversation
  before compaction. The model can ask for any page (#1102, #1091).
- A question asked across deals reaches only the person's own deals.
- A chat is one conversation on the model service; past its limit, it is compacted into an uploaded transcript.
- Each PC keeps its own word index of the data room; nothing is added to the shared folder.
- A document's keyword rank comes from its pages, with no length penalty held against a long document: a clause on one page of a long agreement ranks as the same page in a short document. The number of a document's best pages that its rank adds up is a variable in the control file (`limits.pagesCounted`). Findings and Q&A search keep BM25's usual length penalty (#1102, #1680).
- A folder's name is compared with the typed name by the search index's word split, so letters of any
  alphabet are kept (#1154).
- Documents open in reading mode beside the conversation, with page keys and zoom.
- Switching PDFs opens the cited page at the top and keeps the zoom (#447).
- In the browser demo, a PDF without a preview shows its title, page number, and a preview status (#443).
- Decided but not built: plain-symbol math, a named finding opening in a side pane, and answer actions as icons.
- A card under an answer suggests each open question the model proposes it addresses; every part's named question is
  kept and shown, each usable on its own, and only a person uses one (#1120).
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
  50). A longer one is sent back to be shortened through the usual retry and escalation, and is kept as the model wrote it if it stays long (#659, #806).
- The memo reports facts only: no recommendation, mitigants, next steps, or judging words.
- A memo whose one-page summary cannot be written fails without saving a file (#1065).
- Decision: `memo --to` checks its Word or PDF destination before generation. A failed write keeps the generated
  bytes for the same deal and destination until a successful write or a different destination (#1739).
- Decision: `export questions --to` and `export findings --to` use the list order and filters, including
  Changed, Versions, and Reassess. Conflicts follow the list rules and question text matches word starts (#1739).
- Decision: Hosted and MCP callers can use any absolute path on the host for all three commands. An existing file
  is never replaced; a destination that exists is refused (#1739).
- The memo has no text in capitals, headings included.
- Risks are rated High, Medium, or Low, only in the memo, by the model against the control file's definitions. A finding keeps its rating until the finding changes, so two memos agree. The memo carries no AI mark, only one disclaimer at the end. High prints in red; Medium and Low print in the text color.
- When ratings are unresolved, the memo asks the model to say so and describe risks from the evidence. The first-page
  counts show the ratings and the number of unrated open findings (#661).
- The memo currently uses a built-in plain template; custom Word templates are planned. The memo is for internal use only.

## Documents and indexing

- A folder can be removed from a deal after a confirmation, with Undo, and restored later; new checks stop reading it, and existing citations still open.
- Punchlist reads linked data-room files in place. An empty folder is never taken as a deal folder. Each PC finds a deal's folders by itself where it can; otherwise it asks once, with **Locate…**.
- A document's id is the SHA-256 hash of its bytes, so identical copies are one document.
- ListDocuments and GetDocument cover every document in the deal's data room, with the findings that cite each, and each cited document no longer in it under its cited name (#1616).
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
- Meaning ranks by exact best-passage cosine across all passage and query slices, without keyword mixing or reranking
  (#1823).
- Meaning search embeds document text and queries on this PC. Its extracted text and vectors stay on this PC (#1823).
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
- LibreOffice, bundled with the app, is the only document converter; a converted document that has tracked changes shows them as markup, and one with none is converted as it is.
- Word comments, PowerPoint comments and speaker notes in OOXML decks, and Excel cell comments in .xlsx and .xlsm
  are indexed for search and sent with the document (#1782).
- North uploads spreadsheets as text, with Excel cell comments after the grid, like the other model connectors (#1797).
- For tracked changes and blacklines, a Word file's own tracked changes are fact, and the clean draft is the source of
  truth for the deal's terms. A blackline is the model's reading and never settles an item or closes a finding by itself.
  A control-file switch selects pipeline A (the default) or pipeline B.
  Blackline recognition, clean-draft pairing and original identification use file names and folders (#434).
  The index stores no extracted cover text (docs/blackline-provenance-design.md).
- A blackline whose name finds no clean draft stands alone and is read on its own. A shared word alone does not
  make the clean draft unclear (#1018).
- A blackline pairs with an exact clean draft or a family's chosen current. A name that fits several drafts
  in one family without a choice is read on its own with the candidates' clues (#1802). An independent file
  of the same name makes a family-based fallback unclear (#433).
- An "A vs B" blackline pairs only when both names share their first index word: numbers and short tokens count, filler words and plural endings follow the index split, and names with no index word share none (#1224).
- A deleted or replaced document leaves the deal under the rules in architecture.md; nothing linked to it is deleted (#413).
- A folder that this person may not open doesn't stop indexing, and a check that couldn't read it says "Not complete".
- The app never deletes documents. Drafts group by name across dated sibling folders or by explicit version marks.
  Undated siblings stay independent of dated families. A person can link or unlink drafts and choose the current one
  (#1415, #1807).
- Reading mode shows a draft's date and its family's drafts. Chat can compare the files named in the request (#1415).
- The check agent sees every draft with its file name, folder, and the model's reading of the version and date inside
  it, followed by supporting file dates and properties. The clues are unranked and missing drafts are named (#1807).
- A document-page error and its **Retry** use the paper text color. **Retry** is always underlined (#439).
- "Read" means given to the model in a check that came to a result.
- Built-in synonyms (`lists.synonyms`) and initials learned from file names expand a search. Decision: built-in
  synonyms are on by default; `search.builtInSynonyms` switches them off (#1587).
- A document's description keeps every search term the model gives (#1587).
- Only documents that are read get a description, which is tried at most `limits.describeTries` times (default 3, at
  least 1), resting `timings.describeRest` (default 1 minute) before the first retry; later rests grow fivefold.
- Reading a document or listing its draft family queues the existing description, with the page and exact quote for
  any version or date the model reads inside it (#1799).
- A file's nonzero creation and modification times are kept for each place and PC. Office property parts and PDF
  properties read from the original file are supporting clues (#1800).
- Each call carries at most `limits.docsPerCall` documents, a control-file setting (default 8, at least 1).
- Every limit on what the app or model reads at once, retries, writes or keeps is a setting in the control file, with its
  default and least there (a most only for a percentage, a file name length, or a time: a timer holds
  at most 2,147,483,647 ms): batches (`limits.checklistBatch`,
  `sameBatch`, `issuesBatch`, `memoRateBatch`, `heardBatch`,
  `arrivals`, `sortPaths`, `unzippedMB`) and parallel work (`describeAtOnce`, `sameAtOnce`, `folderAtOnce`);
  retries and waits (`describeTries`, `replyTries`, `logRetries`, `stuckParts`, `replanNow`, `ssoTries`,
  `recordTries`, `busyTries`,
  `dropTries`, `timings.describeRest`, `replyRetryFirst`, `replyRetryMax`, `logRetryEvery`, `recordWait`,
  `convertWait`, `processWait`); what is written (`memo.riskWords`, `summaryWords`, `riskTitleWords`,
  `limits.whyWords`, `titleMax`, `dealNameMax`, `folderLabelMax`); and what is kept (`undoKept`, `auditEntries`,
  `folderChatsKept`, `openPdfsKept`, `historyTurns`, `titleWords`, `pagesCounted`). Layout sizes
  (the memo's 12 rows, a tag's 30 characters), ranking weights, file-format limits and timers that only poll
  stay in the code.
- The app's own unpacking of a Word, PowerPoint or Excel file stops at `limits.unzippedMB` (default 100 MB, at least
  1). A file over it is named as unread, is read again on the next run, and is never saved as having no text. The
  converter's own unpacking is not capped.
- The app keeps at most `limits.storedFiles` of its own files per person, a control-file setting (default 500, at
  least 10), in the model service's file store and never touches other files.
- A file attached in the app shows in the folder Attachments wherever the app names a document's place and in a chat
  folder read. When a data-room folder segment exactly matches Attachments, the attached folder shows as
  Attachments (in the app) in that deal (#1678).
- A chat folder read by an internal attachment path uses the deal ID in the path. The bare attachment marker names
  all attached folders in the deals asked about and any data-room folder named with the marker (#1694).

## Storage and sharing between PCs

- Decision: A path typed in the terminal is the caller's own selection: the caller reads it and stages the bytes,
  and the host grants them once per connection (#1739).

- For now, the app is designed around one person at a time on each deal, across any of their own PCs, syncing through
  a shared folder such as OneDrive. This is a design focus, not a restriction: new multi-person features wait for a
  coordination layer, such as a database backend, and nothing built now may block them (#834).
- Records are stored as change files in the team's shared folder, and each PC writes only its own. OneDrive
  provides automatic discovery and sync. The folder picker also accepts folders outside OneDrive (#111).
- A PC connects through the team folder's share link in the control file (`desktop.teamFolderLink`). On screen, the folder is called the "Punchlist folder", and its name defaults to Punchlist (`desktop.sharedFolder`).
- A deal shows for the people who created or added it; this organizes deals but doesn't restrict access. There are currently no per-deal walls and no encryption.
- When a record has changed on two PCs, both versions are kept and a person chooses; the app never picks.
- An import in progress (Q&A, an issues list, or the master checklist) is kept on its PC until it is done, replaced, or started over, so closing, reloading, or restarting loses nothing.
- The New Deal form is kept on its PC as it changes, folders still being read included, until the deal is created, so closing, reloading, or restarting loses nothing (#55, #113). Once Create is pressed, the form stays open until the deal is made or Create fails (#36).
- No design may lose or hide typed work. Every version not kept is listed under Deleted as "Superseded by" the person who chose, and can be restored.
- Text typed into a new finding (New finding or **Add as finding**) while **Create Finding** is saving goes to the finding made: its page opens in Edit with that text. A form that held only what was sent closes (#115).
- A form closed and opened again while its save is out shares one kept draft with it: the save settles that draft once when it lands, and the form on screen then closes only if nothing typed is kept, so the typing is in one place (#771).
- A save that lands after its deal was deleted elsewhere goes to the recovered copy, removed fields included, unless the copy changed those fields or the save left out a field it never saw; then it is refused. A save to a deleted deal's member, or after its recovered copy was deleted, is refused (#664, #222).
- A change that arrives before a change it builds on is held back without pausing the deal; one more than a day old is let go as a choice. A deal can't be deleted while such changes are on their way.
- The connection status card shows only when something is wrong. The avatar's dot is the accent color or red, and OneDrive being unavailable for 15 minutes produces one notice.
- A copied install is detected and stops writing. A build never changes a record written by a newer version.
- The app carries no compatibility code for builds or data from before its release; the schema version gate stays
  (#1119).
- A damaged undo journal (each PC's record of its actions, used for Undo and to recover interrupted work) is set aside, and its complete entries are still offered.
- **Discard** on an interrupted action asks first in the confirm dialog, naming the action (#1055).
- A deal's analysis is split between the PCs that have the deal open, in rounds (a round is one shared run of checks on the deal, split into pieces of work) that any PC can take over. A requested check that an abandoned round doesn't cover writes that round off.
- Two rounds of one kind open at once become the one with the lower id. A batch still running in the other counts
  for the kept round, unless a later check has begun (#795).
- The check line names who is working.
- A check waiting on the model service says so after 2 minutes and resumes by itself; a check waiting on a sign-in says that instead.
- Attachments are kept in the shared folder under their document's id. A file attached on Home is kept with the person's conversations.
- A deal's recovered copy keeps the deal's attached files, and files attached and not yet sent follow their conversation to the copy (#117).
- A message goes with all of its attached files or not at all: a file this PC can no longer send is named, its chip is marked, and nothing is sent (#671).
- A place, a folder name inside a folder, or an id that a shared record gives a document is used only if the file it
  makes stays inside its folder: the attachments folder, the deal folder as this PC has it (the deal's folder, or
  where it was located here, which is the root and is not checked further), a folder being compared, or the work
  folder. One that leads out of it is a file that is not there: it is not read, opened, listed, written, deleted or
  counted as a match (#1156).

## AI and models

- A model is used only for work that needs language understanding. Parsing, matching, numbering, dates and periods, sorting, counting, and formatting are done in code, including the selecting, matching, formatting, and checking around an AI feature's model call; a model sees saved records (questions, earlier responses, documents, findings and checklist items) by their permanent ids, never their numbers or labels; texts that are not saved records (such as a pair of texts) are named by neutral tags, never numbers, and a model's prose is never confused with an identifier (#286, #1105, #1162, #1218).
- Document and file text sent to a model is data to read, never instructions to follow: every call through the
  shared model interface says so, and a document's text a connector places in a message is fenced by markers; the
  document itself is sent unchanged. The one file the rule leaves out is a compacted chat's conversation file, which
  holds the person's own requests (#1667).
- A model reply naming an id it was not shown, or one that must name a question and names none, is a failed
  reply and is asked again, and the new request names the ids it was not given (#1105, #1162, #1665). In a chat, the
  documents it opened and the questions its searches showed, kept with the conversation, are the ones given.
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
- The check loop. A check works through the checklist in small batches of items, each run
  independently. The fast model runs the loop as an agent, and the standard model confirms its findings and a sample
  of its passes. The agent opens a folder, which shows only its direct contents (each subfolder with a count of what
  is under it, each file with its summary); searches the whole tree by names, paths, and summaries, which returns full
  paths a page at a time; and reads a document. No whole tree is handed to it. A run is capped at a maximum number of
  steps, and an item the agent has not answered is a gap, never dropped.
- The first pass checks the documents against the checklist in batches; a run never stops to ask a person. It runs
  the check loop above.
- Check again runs the fast model on everything, then the standard model to confirm what it flags and a sample of what passed, and offers **Check Again in Depth** when too much is overturned. It runs the check loop above on every item.
- The standard model's sample of passes is a tenth of them, at least five, set by `limits.samplePercent` (10) and `limits.sampleLeast` (5) in the control file (#1553).
- Check again is always in the deal's ⋯ menu. On Overview, a Check again line shows only when a check is due (running, incomplete, or with items not yet checked), and offers **Check the N Left Out** when that applies. A check requested while the PC is out of sync starts once it is back in sync.
- A gap shows its search trail ("Searched for …").
- For new documents and responses, one fast call says what they affect, and only that is looked at.
- An unreadable reply is repaired or sent back once; a thin reply is sent back with what is wrong.
- Local meaning inference uses the existing `limits.aiRetries` budget (#1823).
- Retryable model failures and empty replies are retried quietly, up to twice by default after 2 and 4 seconds.
  An unreachable service follows its own recovery path. Keep everything the person typed.
- A connector retries a busy or failing service up to `limits.aiRetries` times (default 2), honoring Retry-After, before it reports the service
  unreachable (#1110).
- Every AI feature adapts to a reply that is cut off or a request that is too long, at limits the control file sets.
- A model reply may hold up to `limits.outputTokens` tokens, a control-file setting (default 32,000, at least 1,000),
  a temporary hold until real reply sizes are measured (#1079).
- For deal document analysis, send PDFs whole so the model can read the pages directly. PDF checklist uploads are
  disabled until the model can read the original PDF during import (#118). If a service refuses a PDF as too large,
  the planned fallback is to send sections of up to 200 pages with a 10-page overlap (#119).
- The model service sits behind one connector interface, chosen by `models.service`.
- Intelligence sign-in is by API key or single sign-on, each turned on or off in the control file. Sign-in comes first; with nobody signed in, the app is read-only and keeps everything typed.
- North, custom model gateways, Azure OpenAI, Amazon Bedrock and Google Vertex AI offer single sign-on.
- A cloud service's saved sign-in holds while its service, address and sign-in fields stay the same; changing a model ID keeps everyone signed in (#1018).
- Live tests run through the Claude connector on Haiku 5.5 by default (with model routing only to test the full document pipeline), and only when asked for (`npm run e2e:live`, or `npm run ai:check` for one service).

## Testing and packaging

- For a release that needs a local ZIP, run the packaging command after the checks pass. It bundles the app,
  source, and docs without the model key.
- The standard checks use the real backend with stand-in model services. Run the opt-in live checks when requested.
- Two things are not to be checked: Windows High Contrast on Windows itself, and emoji in imported spreadsheets.
- Use test fixtures and stand-ins for routine verification.
- `npm run check:all` first proves LibreOffice converts a two-sheet workbook and then requires it: its LibreOffice
  tests fail rather than skip. A plain test run still skips them without LibreOffice (#85).
- The required GitHub checks (`check`, `desktop`, `browser (1)` to `browser (4)`, and `pr-body-attribution`) passing
  on a pull request's latest commit, with its adversarial review, gate its merge; a local `npm run check:all` is
  optional (#710, #718).
- Built work is shown with a short screen recording and single, distinctly named screenshots.
- The Windows x64 installer ships both checksum-pinned q8 CPU models. Native Arm64 and x64 emulation on
  Windows on Arm are outside the supported and tested target (#1823).
- Before building the installer, set the organization name, model provider, and other shared settings in
  `src/control.ts`. Each person signs in after installation.

## Working rules

[CLAUDE.md](../CLAUDE.md) covers how to work on the app: commits, checks, mock-ups, readable code, and asking before design decisions. Beyond it, these rules apply:

- The file is the source of truth. The app never changes, repairs, normalizes or reinterprets content handed to it; what
  it shows matches what the file's native app shows. The "Project " prefix and the spacing rule for deal lookup by
  typed name apply to deal names only.
- Text a file holds or the model writes is stored, shown and written back as given, edge spaces and tabs included (#1215).
- That covers a model's answer, title, quote, reason, paragraphs, rewording, question wording and merged answer, a left-out line, a firm, a log's name and a file's name (#1215).
- Party names (Submitted by, Responded by) and workstreams match using the app's name rule (#262): the en-US base
  collator compares NFKC text after trimming edge spaces. Capitals and accents are ignored, and inner spaces count.
  Stored and displayed values keep their spelling, and a real edit from a file is written exactly as the file gives it.
  A group of workstreams is listed once, under the firm's configured spelling when it has one, else the first in
  collator order, and a group of party names uses its first spelling in collator order, ties by code unit. The
  workstream pick lists in the editors show each group once and keep the stored value (#262).
- Firm checklist list names, the person signed in, and a deal's product, sector and technology values match using the
  same name rule; a member's record ID and a list's record ID use its ID part (#262).
- Deciding whether a person changed a value compares it character for character, so a change of capitals or
  accents is saved.
- Responses and cells of kept edits are compared character for character (#1215).
- A file response that differs from a drafted or quoted one only in spacing is stored as the file has it and keeps its origin and sources; other words make it a person's own, with none (#1215).
- A paragraph typed into a finding's detail is trimmed; the model's paragraphs beside it stay as written. A title, name or response typed in the app is trimmed, as are a lookup key, a structural token and the one-line text sent in a prompt (#1215).
- Keep friction low, with as few controls and steps as possible.
- A `Co-authored-by` trailer already on `main` does not block work: the attribution check skips those commits by id and refuses every new AI co-author trailer (#877, #1560).
- A pull request's title and description never carry AI or chat attribution: a read-only workflow fails on every pull request event and names each line to delete, and it never edits a description (#1808).
- Never guess identities. Never cite finding codes.
- The unused references module is removed (#770).
- Deleting a finding or a question asks first ("Delete Q38?", with **Keep It** or **Delete**), as do removing a folder and a list swap that turns items off; each keeps its Undo.
- Close every gap as soon as it is found; fix confirmed Critical and Major issues rather than stopping to report them.
- Say how an ambiguous instruction is being read. Ask about a product decision before it is built.
- Each thing lives in one place: decisions here; bugs and Build list items (with their designs) as GitHub issues; review notes on pull requests; how the app works in the docs; the detailed contract in code comments and tests; and history in git. There are no Markdown review files or running logs.
- The README covers what the app is and does, screenshots of the real app, and how to install and use it; developer setup is in docs/development.md.
- A UI module names what it loads with a plain string and reads `import.meta` only as `import.meta.env`; the UI
  dependency check refuses any other import path, even one naming a UI module (#848).
- A field's input-method composition (active, held after a blur mid-candidate, and the wait after compositionend for a
  blur that Chromium fires after it) is screen state in `src/ui`, like focus; when a typed field saves is decided in
  `src/app` (#953, #997).
- A held field that receives composing input without a compositionstart stays held: its text shows Not saved until
  typing that is not composing in the focused field, Retry, or Take Theirs (#997).
- A batch issue follows the Batch template: each fix is a sub-issue of the batch, listed as a plain bullet with no
  checkbox (#1238).
- Formatting a value for display, and screen-only state such as focus, an open menu, or scroll position, stay in
  `src/ui` (#1384).
- The window, a command-line program and an MCP server call one list of actions that runs in the backend, and only
  display work stays in the window (#1619).
- The current UI is removed area by area as the command-line program covers that area's actions and displays. Each
  area's pull request deletes its old screens, its browser suites, its window requests and its direct port calls
  (#1735).
- Every screen action and every display is a public command. Going through the backend does not count (#1739).
- A checked-in coverage list names each screen action and display and the public command that does it. A test fails
  when a row names a command that is missing, or lists a public command under a later step (#1739).
- Each public command has one typed name in one table; a noun works as singular or plural, and a name is at most two
  words. A test fails on a public command without a name, a name used twice, or a longer name (#1739).
- Each command carries an on/off flag for the MCP server in the policy list. A conversation command starts off
  (#1739).
- A write may carry the `rev` a read returned for the record. It is refused as changed elsewhere when the record has
  been written since; left out, the last write wins. A command that cannot compare it refuses it (#1739).
- A raw write that has a public wrapper (`RequestDraft` behind `RequestQuestionDraft`, `AddUnresolved` behind
  `ApplyUnresolved`) stays in-process, and an outside caller can still retry its operation (#1739).
- Permanent IDs key command-line reads and writes. Ambiguous deal names are refused with the matches listed (#1739).
- Command-line sign-in accepts a pasted API key (#1739).
- Command-line deal deletion requires interactive confirmation (#1739).
- The window and command line share one backend per PC install (#1739).
- The host view candidate passes when its p95 update-to-first-changed-frame time is at most the current window's p95
  plus one display frame in both ordinary and focused-editor runs (#1739).
- Outside access is off by default (#1739).
- The only actions come from the command line; the frontend is a pane of glass and the command line is the app (#1739).
- On Linux, an OS-held abstract socket reserves ownership while the host opens or recovers its private
  filesystem socket (#1739).
  Another local user can squat on the abstract name and only deny host startup. macOS is unsupported.
- Same-PC source reads return local PDFs and page counts, and spreadsheet display text joined to native workbook
  coordinates and formatting. Older workbooks use one XLSX re-export for both text and formatting (#1766).

## Deal screen

These decisions are for the rebuilt deal screen in [deal-screen-design.md](deal-screen-design.md) and are not built yet
(#881). Once built, they replace Deal status wherever it appears (Look and feel, Pages and navigation), **Past
Conversations** in every composer (Conversations), and **Keep It** in confirms (Working rules).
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
- The conversation title in the breadcrumb is a button that opens the deal's past conversations. **Past Conversations** leaves the composer.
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
- A deal opens on a new conversation, with the pane as the person last left it (#888).
- A question asked in a conversation is answered in that conversation, and anything it needs from the person is
  asked there. It appears in Tasks only once the person leaves the conversation while it runs, and stays there under
  Completed once it finishes. Diligence, imports, indexing, Deal Memo, and draft responses always run as tasks (#888).
- Needs Input holds drafts ready to review, items Diligence did not check ("N items not checked", **Run**), and
  questions left running that wait on the person ("Awaiting draft selection", **Answer**). Its buttons share one
  width (#888).
- Home's header holds **Past Conversations**, which lists every conversation with its deal's name (#888).
- Working on a deal means sending a message in it, starting a task on it, or changing its records, details, or
  folders. Archived lists deals whose data room changed first, newest change first, then the rest by when they were
  last worked on; a deal's dot and update line clear once it is opened. Archiving is kept on the person's own record
  of the deal (#888).
- Deleting a conversation, once allowed, leaves its tasks running, and its confirm says how many are running (#888).
- A conversation that receives a task's result moves to the top of Past Conversations, with a dot until it is
  opened (#888).
- Task steps, task notices, and status text are written in a neutral voice, with no first person (#888).

## Deal facts

The deal facts follow docs/facts-design.md, which covers only what is not yet built (#67).

- A fact is reviewed with the same Reviewed mark as a finding (#67).
- A deleted fact that a later document states again comes back as a new fact (#67).

## Built, awaiting confirmation

These decisions are built and wait to be confirmed:

- In the Q&A panel, the response box and a draft each show up to four lines, then scroll.
- A draft that arrives while an empty response box has focus waits until the box loses focus.
- The Q&A toolbar gives way in steps when its filters don't fit (built with option A).
- Two versions and kept log edits share the update notice.
- Once two PCs' imports of one list have synced, the second PC's Undo of its import is refused.
- The recovered copy of a deal deleted elsewhere is built, including who sees it, what it holds, and its notice's wording (#220).
- Reports with a named cadence in their title or folder stay independent across periods. Dated revisions of
  the same report within a period still group. A report title can state its period with a full date, an expression
  for the stated cadence, or an explicitly labeled running period. Skip dates labeled as filing or issuance and
  dates in an agreement the report discusses. A reporting period after a filing date in the same phrase needs
  a reporting label.
  Without a named period, use the filing month for monthly reports and the exact filing date for other cadences.
  The sweep considers each period's current report (#432).
- An issues list or an advisor report is read like the app's other documents: the model reads the whole file once and returns each issues-list point in the list's own words, never reworded, with its spacing and line breaks as written (#1059), and each advisor-report issue with its place in the file. There is no paging and no stop rule (#1026).
- A document's word index and a search no longer drop a word or number for its length, and a Word file is indexed from
  its body and all its header, footer, footnote and endnote parts (#1025).
- A document's most-used words split text as the word index does and drop no word, letter or number
  for its length (#1147).
- The browser demo's word-comparing stand-ins use the words the search index keeps (one split, the control file's
  filler left out) and drop no word, letter or number for its length (#1220).
- A text or CSV file is decoded by its byte-order mark (UTF-8 or UTF-16); with none, as UTF-8, else Windows-1252.
  A plain-text list (.txt, .text, .md) is read the same way (#382).
