# Deal facts: the fact record and how it follows the rules (not yet built)

This design describes a deal's facts: a lasting, cited list of its key terms, kept current as documents arrive (#67). It
covers the record and every rule it must follow before any code is written. Nothing here is built. When the facts are
built, this file is replaced by a section of [architecture.md](architecture.md) and the lines it adds to
[decisions.md](decisions.md), and every link to this file is removed.

What a fact is for: the check agent, the chat agent's `brief` tool, drafts and the memo read a deal's facts first,
instead of finding them again each time, and a document that states a fact differently is noticed at once.

Not covered: the on-screen badge and the facts page (mocked first, in dark and light at 1280x736 and 1024x640, and
checked by script and by eye), and the CLI and MCP programs, which receive every action here through the one action list
(`ACTIONS`, `CATALOG`; architecture.md, "The Store and commands").

## 1. Decisions this design needs

This design records no decision: a decision line states what was decided, and these are written into decisions.md in
the pull request that builds the first step that needs them. Until then the lines below stand. A call that departs
from a recorded decision or rule, or that no recorded decision asks for, is labelled **Proposal**: it goes to a person
first and is built only if they agree.

- Replaced, in place and by their quoted text: "Core documents are worked out on each PC without a model", the
  core-family and core-series lines, and the core-set clause of the line that splits the core set and a document's
  most-used words as the word index does (the word-index part stays). The core set becomes the model's survey
  (section 8).
- Replaced, only if the first Proposal below is agreed: "The app never rewrites a finding by itself." Without it the
  line stands and a material change only marks the finding.
- Added: a deal keeps a versioned list of facts, each with its source; facts apply at once with no confirmation; a
  superseded value goes to history and is never deleted; a person can correct a fact; a new document that states a fact
  differently supersedes the old value. #67's text, where a person confirms each proposed value, is replaced to match.
- Added: the replaced-by link, when its step is built (a model proposal that code checks by id and a person can
  remove); a red count on an item that a fact change
  made worse, cleared when the item is opened (section 10); the core set as the model's survey and its record
  (section 8).
- The build pull request also amends every place that says only a person changes a record's state, to name the
  exception: the product rule in CLAUDE.md and AGENTS.md (the same text in both), the line in architecture.md ("Only a
  command that a person triggered changes a record's state. The backend adds findings and may mark a finding 'to
  reassess', and nothing more"), rule 1 of linking-design.md, and, if the re-read Proposal below is agreed, the
  comments that say a
  finding is never rewritten (the `checkAll` comment in `src/ports/index.ts`, the `mark` comment in
  `src/backend/ai.ts`). The core record (section 8) is a record the app writes with no person acting, so it is named in
  the amendment too. A decision line cannot override a rule written in those files.
- **Proposal: an automatic re-read of a finding, with `facts.rerun`.** Nothing recorded asks for it, and it departs
  from "The app never rewrites a finding by itself" (decisions.md), from "Nothing is overwritten until a person picks"
  (#67), and from the architecture line above. The control file option `facts.rerun` (`auto` or `approve`, section 6)
  belongs to it. Section 6 says what it would change. Without it, a material change marks the finding "May be out of
  date" and a person presses **Update from Documents**, which is today's way.
- **Proposal, part of the one above and agreed only with it: a finding marked Reviewed is not re-read.** It would
  change the line "An update that replaces the finding's words clears Reviewed and keeps the earlier text under
  'Previous version'" (decisions.md) for an automatic update, so a person's review is never cleared with no Undo.
- **Proposal: `ConfirmFact`.** A person confirms an AI value as it stands (section 5), so a confirmed value is never
  replaced by a reading. No recorded decision asks for it; without it a person's only way to keep an 'ai' value is
  `CorrectFact` with the same words, which would call it the person's own.
- Rules the build also checks and amends where they name what the design changes: "Only documents that are read get a
  description" (decisions.md; the survey reads documents so that it can describe them); "the standard model confirming
  any doubts, before a finding is marked to reassess" (architecture.md; a fact change follows it, section 7);
  item 8 of linking-design.md's section 1 (reviews run only on demand: a
  fact-driven look of an item records a result and the badge, and never resolves or closes an item); the core-set
  material that #1585 removes (decisions.md, the Core documents row and `coreBest`; architecture.md, `core.ts`;
  core-documents-design.md; core-families-design.md).

What #67 asked for and this design does not carry: a firm's list of fact names in Settings (facts are found by the
model, with no fixed list), the memo's summary as the first source of values, and "as of [date]" shown beside a value
(the value's `at` is when it was written, not a date the document states). #67 stays open for them. A fact whose
source has a newer
draft is covered by new-document screening (section 7). A reader of a fact (`brief`, a draft, the memo) is told when
`stale` is set, when that reading is built.

## 2. Existing parts, and the path each rule follows

- **A record that two PCs can change:** `Record`, `rev`, `expectedRev`, the version graph and design B
  (architecture.md, "Storage shared between PCs"; `src/domain/versions.ts`, `src/backend/changeLog.ts`)
- **A person deletes and restores a record:** `DeleteFinding`, `RestoreFinding`, `Tombstone`, the Deleted list
  (`src/app/commands/findings.ts`, `keptVersions.ts`)
- **Undo of a change:** the command's `inverse`, as `RestoreFindingSnapshot` does for a finding
- **A deal deleted elsewhere:** `recoveredDeal` and `COPIED` (`src/domain/recovered.ts`)
- **Work one PC does for the deal:** a piece of a round, claimed and taken over by `src/backend/rounds.ts`
- **What new documents affect:** `affects` (`src/backend/ai.ts`), the one fast call for new documents
- **A write a round makes on a record in two versions:** the backend writes with `repo.transaction`, with no command,
  journal or inverse (`tryMark`, `src/backend/ai.ts`). A finding in two versions returns `waits`; `owe` writes an
  `owed` line in the deal's shared check log and `payOwed` writes it on the next run on any PC (`CheckLine.owed` and
  `paid`)
- **A mark that something may be out of date:** a finding's `updated` and `updatedWhy`, shown as "May be out of date"
  with **Update from Documents**
- **A finding re-read:** `Reassess` and `ApplyReassessment` (`src/app/commands/findings.ts`), which a person starts
  today; a round has no way to start one (new, section 6)
- **A marker cleared by opening:** `prefs.qaSeen`, `qaChanged` and `markQaLogSeen` (`src/app/state.ts`,
  `src/app/qaLog.ts`)
- **A cited source, checked in code:** `Source` and the rule "a citation is kept only if it names a document that was
  sent and a page that document has"
- **A model reply code cannot use:** the one retry policy (`src/backend/retry.ts`), which asks again for a reply
  naming an id it was not shown

## 3. The fact record

A fact is a record of kind `fact`, filed under its deal like a question or a finding.

```
Fact   id        x_ and a ULID, drawn when the fact is made
       dealId
       name      the words that the model or the person gave it, kept exactly
       value     the current Value
       earlier   Value[], newest first, append-only: every value this fact has had
       stale     optional { why, proposed? }: the fact's "May be out of date" mark

Value  text      the value, as the document states it, or as the person typed it
       source    optional Source (doc, loc, docId, quote): a value from a document cites it; a typed one cites none
       origin    'ai' | 'human'
       by        the person, for 'human'
       at        when the value was written (bookkeeping between PCs; section 4)
       why       for an 'ai' value that replaced another: what changed, in a few words
       confirmedBy, confirmedAt   optional: a person confirmed this value as it stands (`ConfirmFact`, section 5)
```

- **A fact's id is drawn, not derived.** A derived id would have to be made from the name, and two names that mean the
  same cannot be told apart without guessing. A fact's identity is therefore its id. A reading is normally done by one
  PC (section 4), so no id has to agree between PCs.
- **The earlier values are inside the record.** They travel with it to a recovered copy and a restore, and the history
  shown for a fact is `earlier`. Audit entries are written as for any record (`created`, `edited` with the old and new
  value, `deleted`, `restored`), but nothing reads a fact's history from them.
- **A superseded value is never deleted.** A new value is added at the front of `earlier` as the old one moves in.
  The Deleted list keeps its own meaning: whole records, and versions a person's choice did not keep (decisions.md,
  "Every version not kept is listed under Deleted as 'Superseded by'"). Earlier values are not entries there.
- **A source's date.** The document's record holds only when a PC first saw it (`seen`, `DocRecord` in
  `src/backend/documents.ts`), not a date the document states, so no date is stored on the value or shown from the
  record. The value's `at` is the only date, and "as of [date]" is left out (section 1). The source's `docId` is the
  file's content hash, so the document it names never changes.
- **The model sees** each document by its permanent id and each fact by its `x_` id, never by a number or label it
  could confuse with a quarter or a question number.
- **No value is invented.** A document that does not state a fact yields no proposal. A failed read never records
  "no facts" or an empty value; it leaves the facts as they were.

## 4. Sync and two versions of a record

- `fact` joins `RecordKind`, `schemaFor`, `KINDS` in `logRepository.ts` and `CLASH_KINDS` (`src/domain/model.ts`), so
  a fact changed on two PCs,
  or deleted on one and changed on another, shows design B: the person picks a version, then confirms, and until then
  the record takes no edits (decisions.md, the line on a record changed on two PCs). The version not kept is listed
  under Deleted as "Superseded by", as for a question or a finding (`keepAside` and `RestoreVersion` gain `'fact'`).
  The conflict screen lists a fact's fields (`src/ui/conflict.tsx`).
- **Bookkeeping.** New work: `src/domain/versions.ts` leaves out a response's top-level `provenance.at`, among other
  bookkeeping fields, and no value's `at` or `why`, so it gains the values' `at` (the current value's and each entry
  of `earlier`) and `why`. Two people who type the same
  correction write it at two times, and the model words a reason differently on two PCs; neither makes a second
  version. Who typed a value (`by`) counts, as a responder's name does.
- **One PC does each reading.** Every automatic write comes from a piece of the deal's round (`fact:` pieces, beside
  `item:` and `finding:`), so rendezvous hashing, claiming and taking over by a quiet member already apply. Two PCs do
  not normally read the same documents for the same facts. A reading is written only while its PC still holds the
  claim on its piece. A piece taken over from a quiet member can still be finished by the first PC when it returns; the
  result is a second, separate fact, never a lost one, which a person deletes (section 9). If two PCs write different
  values onto one fact, they are two versions of the record and a person chooses; the app never picks one.
- **Two PCs deleting or restoring** a fact follow the finding rules unchanged (decisions.md, the lines on the same
  deletion put back on two PCs, #401).
- **An automatic write to a fact in two versions, or deleted, is not made.** The Store refuses a write to a record in
  two versions (architecture.md, "The Store and commands", step 3), and a round does not go through the Store: it
  writes with `repo.transaction`, as `tryMark` does, so a fact reading is a backend write of that kind (new work, not a
  command). A fact in two versions makes the write return `waits`; the reading is kept as an `owed` line in the deal's
  shared check log (new: `Owed` gains a fact reading, with its documents, value, source and reason, beside a finding's
  mark) and `payOwed` writes it on the next run on any PC once the person has chosen. A person who chooses on another PC
  releases it the same way, with no restart of the PC that read. A reading released after a choice never replaces the
  chosen value: it sets `stale` with the value it proposes (section 6), so the app never picks over a person's choice.
  A reading that names a deleted fact is refused by code and dropped; Restore brings the fact back as it was.
- **Old builds.** There is no migration code (architecture.md, "Known limits"). `schemaOf` gives a fact schema 1.

## 5. Commands, Undo and who can change what

- **`CorrectFact`.** Who: a person. What it does: writes a new 'human' value; the old value goes to the front of
  `earlier`; clears `stale`.
- **`DeleteFact`, `RestoreFact`.** Who: a person. What it does: as `DeleteFinding` and `RestoreFinding`; the delete
  confirms first and has Undo.
- **A fact reading** is a backend write of a round, not a command (section 4): it makes new facts, supersedes 'ai'
  values and sets `stale` (section 6), and it has no inverse.
- **`UpdateFactFromDocuments`.** Who: a person. What it does: takes `stale.proposed` as the new value, or reads the
  fact again when there is none. The value it takes keeps its origin ('ai' stays 'ai'), and a person who took it has
  confirmed it (as `ConfirmFact`, below), so the next reading does not replace it.
- **`ConfirmFact`** (new; Proposal, section 1). Who: a person. What it does: marks the current value as confirmed as
  it stands, keeping its
  origin and source and adding who confirmed it (`confirmedBy`, `confirmedAt` on the value, bookkeeping as `at` is), so
  the app never overstates (linking-design.md rule 2). A confirmed 'ai' value is not replaced by a later reading: it
  gets `stale` like a 'human' one. Undo is `RestoreFactValue`, which puts back the value as it was before, including
  its confirmation. A person's choice between two versions of a fact confirms the version kept in the same way.

- Every command has an `inverse`. A change of value is undone by `RestoreFactValue`, which makes the replaced value
  current again and moves the value it displaces to the front of `earlier`; it does not put the whole record back as
  `RestoreFindingSnapshot` does (it also puts back `stale`), so no undone value leaves the record, including one a
  person typed and then undid. Undo
  runs it on the PC that ran the command and is refused if the record has changed since (architecture.md, "The Store
  and commands"). The inverse of a delete is `RestoreFact`; of a new fact, `DeleteFact`.
- **An automatic write offers no Undo.** No person acted, so no notice with **Undo** is shown, and notices appear only
  on the PC that acted (decisions.md). A person who disagrees with a superseded value uses it again with `CorrectFact`,
  which keeps every value in `earlier`.
- A correction that one person types on two PCs from the same value is one version (the bookkeeping above); one typed
  from different values, or by two people, is two versions and a person chooses.
- Each command is in `COMMANDS` or `ACTIONS` with a description, an input schema and `confirms`, so the window, the CLI
  and MCP receive it together. Reads (`ListFacts`, `GetFact` by id or name, paged as other lists are, with each fact's
  `earlier` and `stale`) are actions. A name matching more than one fact is refused with the matches listed, never
  guessed.

## 6. What an automatic run may change

- **A fact with an 'ai' value no person confirmed.** May: replace the value when a document states it differently; the
  old value goes to `earlier`. Never: edit or drop an earlier value.
- **A fact whose current value is 'human' or confirmed.** May: set `stale` with the proposed value and the reason.
  Never: replace the value.
- **A fact in two versions, or deleted.** May: nothing; in two versions, the reading is kept and written after the
  choice (section 4);
  deleted, it is dropped (section 4). Never: write to it.
- **A new fact.** May: make it, citing a document and place that code checked.
  Never: make one that names a document or page that does not exist (the reading's own check, new, treats such a reply
  as unusable and asks again by the retry policy).
- **An open finding a changed fact touches.** May, by default: set "May be out of date" with the reason (the existing
  mark, `updated` and `updatedWhy`, set by `tryMark`), and wait for **Update from Documents**. Proposal: when the model
  calls the change material and `facts.rerun` is `auto`, re-read it. A round cannot start `Reassess` today, so this is
  new work: the backend would write the result with the checks `ApplyReassessment` makes, and its transaction would
  carry the finding's `rev` so that a change made meanwhile refuses it. Only a finding whose words the app wrote is
  re-read; one a person rewrote (`ownWords`, `src/domain/model.ts`) is never re-read, because `ApplyReassessment`
  replaces `body` without looking at who wrote it. The result also keeps every source the finding has, after the reply's
  own, because `ApplyReassessment` keeps only the sources added while it ran, and an earlier attachment is a person's
  choice. Proposal: a finding a person has marked Reviewed is not re-read
  either; it gets "May be out of date" and waits, because clearing Reviewed with no person acting would lose the review
  with no Undo.
  Never: change its status, clear Reviewed, or touch a closed finding (it keeps its dot and **Reopen**), or one a
  person changed while the re-read ran (the update is refused).
- **A settled item with no finding.** May: look at it again as a piece of a round (`item:` piece,
  reason "a fact changed"), as new documents already do. Never: change an item a person's finding
  or decision holds.
- **Anything else.** May: nothing. Never: change a status, a response or a record
  a person wrote.

- A person's value is never replaced by the app. This follows "Only a person changes a record's state", the rule that a
  typed response stays as typed, and "An edit made in the log wins over the app's value".
- **The exceptions.** Without the Proposals, the app's only writes are: new facts, superseding an 'ai' value that no
  person confirmed, `stale` on a fact, the core record and its 'ai' entries (section 8), and the existing mark on a
  finding. All but the last are new and need the amendments in section 1. With the re-read Proposal, a re-read of a
  finding is one more.
- **A source that leaves the data room** does not change a fact. The fact keeps its value and source (decisions.md,
  "nothing linked to it is deleted"), and gets `stale` with the reason a finding gets ("A document it cites is no
  longer in the data room"), set by code, with no model call.
- **`facts.rerun`** in the control file chooses between `auto` (the default) and
  `approve`. It is an option no recorded decision asks for (Proposal). It matters only if the re-read Proposal is
  agreed: `approve` then gives today's behavior, a material change marking each touched finding "May be out of date",
  with nothing re-read until a person presses **Update from Documents**. The control file is read when the app is
  built.
- **Items.** The mark exists on findings only. A settled item with no finding has no mark to set, and new documents
  already send it for a fresh look with no approval; a fact change does the same, under `auto` and `approve` alike.

## 7. How a change reaches the checklist

1. **Facts first.** The one fast call for new documents (`affects`) also lists the deal's facts, by `x_` id, as targets
   and says which ones the arrivals state differently. A reply naming an id it was not shown is unusable and asked
   again. Each named fact then goes to a reading of the new documents against that fact, with the call's size and prompt
   checked first (the same `inParts` sizing as the other targets). The reading applies at once, as the backend write
   of section 4.
2. **Code narrows.** The items and findings that cite the old value's source document or the new one, by `docId`:
   a finding's `sources`, an item's latest result line (its `docs` and `where`, which are cited or read). No record
   links an item to a fact, and none is
   added. A fact that nothing cites reaches nothing.
3. **The model judges.** For those only, the fast model says whether the change is material, and why, in calls sized as
   the others are. The reason is stored on the round's line and read through the action. "Material" is the model's
   judgement; nothing in code decides it. As for new documents, the standard model confirms any doubts before a
   finding is marked (architecture.md).
4. **Then.** A material change on a finding sets "May be out of date" (or, if the re-read Proposal is agreed and
   `facts.rerun` is `auto`, re-reads it); one on an item adds an `item:` piece to the round. An immaterial change
   sets no mark. (New: no code marks anything from a fact change today.)

## 8. The core set

The core set is the key framing documents of the deal, found by a fast-model survey, and used only to choose what the
fact reading opens. It never chooses what a check, draft, memo or recheck reads.

```
Core   id        k_ derived from the deal (derivedId('k', ['core', dealId])), so every PC has the same record
       dealId
       docs      { docId, by: 'ai' | 'human' }[]: the set
       removed   docId[]: documents a person took out
       complete  false while a survey was cut short by the agent's step limit
```

- **One record per deal, derived id.** It is made once, by the PC that runs the survey, as a piece of a round (as
  above). Two PCs that each make it before seeing the other's make one record with two versions, and a person
  chooses (design B). It joins `RecordKind`, `schemaFor`, `KINDS`, `CLASH_KINDS` and `keepAside` (which handles only
  questions and findings today), so the version not kept is listed under Deleted. A survey racing a person's
  `SetCoreDocuments` makes the same two versions. It is never deleted, like a
  deal's items: a person adds and removes
  documents, which is `SetCoreDocuments` (one command, one Undo), never the record.
- **A person's add and remove stand.** A run's result is the person's added entries, plus the agent's documents
  that are not in `removed`. Every removal, whoever added the entry, is kept in `removed`, so the survey does not
  bring the document back; a person who adds a document again takes it out of `removed`. A test covers add, remove,
  then a survey that continues.
- **The survey** is the check agent's loop (`src/backend/agentCheckLoop.ts`, with the folder listing of
  `agentTree.ts`). It browses a folder at a time, with counts, and never reads a folder whole (the chat agent's folder
  tool, `agentFolder.ts`, does, and a large one only once the person has agreed). It opens a document through the
  existing per-document description (`AiDocs.describe` and `describeSoon` in `src/backend/ai.ts`: the whole
  file, once, a short description back), which the survey waits for with `described`, so
  a summary, never the whole text, returns to its
  conversation. A document whose description failed every try (`limits.describeTries`) is not asked about again on any
  PC (the
  description rule in decisions.md); the agent is told it is not described, never that it is empty, and a person can add
  it to the set by hand. The agent's step limit
  is the only bound. A survey cut short keeps what it
  found and is not recorded complete (`complete: false`); the next run continues it. A failed run is retried by the
  usual policy and records nothing.
- **Re-run with new documents.** The one fast call for new documents also names which arrivals are key framing
  documents, given the descriptions of the current core documents, and which current core document, if any, an arrival
  replaces (the replaced-by link, a later build step that does not exist yet: the model proposes it when it describes a
  document and code checks the id).
  Code writes the new member and takes an 'ai' entry out of `docs` when a link replaces it; the replaced document stays
  searchable. A person's added entry is not taken out by a link. A new core document starts a fact reading of that
  document alone.
- **What the old core set did is not passed on.** The code-computed core set and its jobs today (breaking ties in
  ranking, a round's `core`, the progress counts, the Overview Core documents row) are removed by #1585 before this
  record is built, and the fact reading does not depend on the old set. The new set is read only by the fact
  reading.
- **The first run** is a piece of the first pass, after the room is indexed, and its facts reading follows it.
- **Recovered copy.** A copy is indexed and gets a first pass, so its first reading lists the copied facts by id, as any
  reading lists a deal's facts, and does not make them again. The copy's core record takes the copy's own derived id
  (section 9), not a remapped one.
- A deal with no core documents found has an empty set and no facts; the person adds documents.

## 9. Deleted, recovered copies and history

- **Deleted.** `DeleteFact` writes a `Tombstone` of kind `fact` with the record as its snapshot. The Deleted list shows
  facts beside findings and questions (it lists those kinds today), with who deleted each and when, and **Restore**.
  A re-run lists a deleted fact to the model, by id, as removed by a person, and code refuses any reading that names
  it. A reading that proposes the same thing as a new fact, without its id, makes a new fact: a later document can
  state a deleted fact again, and the new fact cites that document. Stopping it would mean comparing names, which is a
  guess (CLAUDE.md, "Do the simplest thing that meets the ask"). This is a known limit of the design, and the person
  deletes the new fact again. The model is told not to propose a deleted fact; code does not rely on it.
- **Recovered copy.** `COPIED` gains `fact` and `core`. `recoveredIds` gives a fact its new id as it does a question
  (`derivedId('x', ['recovered', copyId, oldId])`), and a core record the id `derivedId('k', ['core', copyId])`, as
  an item takes `itemId(copyId, text)` (new: `recoveredIds` gives every other kind the `['recovered', ...]` form today),
  so the copy's lookup by deal finds it. A value's `docId` is a content hash and
  stays; the copy re-indexes its documents under the same ids. Facts and their tombstones are copied with their
  earlier values.
- **History.** `earlier` is the history (section 3), so a fact's whole history is in its record, in the copy, and in
  the values a restore or an Undo puts back.

## 10. The badge and "opened"

A change that makes an item worse shows as a red count on the item and on each place that leads to it, until the item
is opened. Nothing is written into the chat.

- **"Worse"** is a fixed order of an item's settled result (`Outcome`: ok, finding, gap, unsettled,
  `src/backend/ai.ts`):
  `ok` to `gap`, `ok` to `finding`, and `gap` to `finding`. No other change counts (an unsettled result cannot tell),
  and there is no score. It is read from the round's result line for the item, compared with the item's latest result
  before the round (`prior` in `open`), for a piece whose reason is a fact change. The fast model's look is not that
  result: a flagged look is settled by the standard model's full check (`flaggedNeed`, `src/backend/rounds.ts`), and a
  pass can be overturned by the sample, so the badge reads the result line, never the look. No record is added.
  `itemStanding` (`src/app/state.ts`) reads `ChecklistRow.result` and adds the person's side (kinds satisfied, gap,
  finding, person, gone), so the badge is separate from it.
- **A change's id** is its round and item. The marker is cleared by opening the item.
- **"Opened" is kept per PC.** The marker reuses what the app does for a changed Q&A cell: `prefs.qaSeen` maps a
  question to the update it was last opened after, lives in the PC's local store, and clears when the question is
  opened. The fact badge adds a map of the same shape (the item to the change last opened), in the same prefs. A new
  worse change has a new id, so it counts again after a clear, and changes older than the item's latest are forgotten as
  `markQaLogSeen` forgets them. A second PC shows the badge until the item is opened on it too, as a changed Q&A cell
  does.
  Keeping it with the person across PCs would need a synced record of its own, with its own two-version rule, for a view
  convenience; it can be added later without changing anything above.
- **Where the code lives.** The selector that finds the unseen worse changes, the counts for each place, and the
  function that clears one are in `src/app` (`state.ts` and a workflow function), so `src/ui` shows state and calls
  them. The new `NeedsAttention` action returns the same list to a CLI or MCP client, and the new `AcknowledgeChange`
  clears one
  there, with the function the window calls on opening.

## 11. What each build step must prove

Each needs a test that fails without it, at deal scale (2,000 documents, 100+ facts, 100+ findings and items):

- A 'human' value is never replaced by a reading; the reading sets `stale` and a person's **Update from Documents**
  takes it.
- A reading that finds its fact in two versions is kept as an `owed` line, is written by `payOwed` on another PC after
  the person chooses, and then sets `stale` and never replaces the chosen value; one that finds its fact deleted is
  dropped and writes nothing.
- A finding a person rewrote or marked Reviewed is not re-read, and a source a person attached survives a re-read (if
  the re-read Proposal is agreed).
- A material change marks a finding "May be out of date" and an immaterial one marks nothing.
- A confirmed 'ai' value, a value kept by a person's choice between versions, and one taken with **Update from
  Documents** are not replaced by a reading; each gets `stale`. Undo of `ConfirmFact` leaves the value as it was.
- A fact deleted by a person is not written to by a reading naming it.
- Two simulated PCs: each reading is done by one PC; two differing values for one fact are two versions.
- A correction one person types on two PCs from the same value is one version, and so are two readings that differ only
  in the reason's words.
- Two surveys, or a survey and a person's `SetCoreDocuments`, make two versions of the core record, and the one not
  kept is listed under Deleted.
- A deal deleted elsewhere with changes here keeps its facts and its core record in the copy, and the copy finds them.
- The unseen count survives a restart, clears on opening, and counts a second worse change again.
- A reading that cites a document or page that does not exist is refused and asked again.
- Undo of a correction (A to B, then Undo) leaves A current and both A and B in the fact's values.
- No code ranks, scores or compares names or words to find a fact, the core set, a duplicate or a narrowing.

## 12. Calls this design makes

Each follows an existing rule where one exists, named above:

- A fact's id is drawn, and nothing compares names (sections 3 and 9).
- Earlier values live inside the record (section 3).
- A person's value is not replaced by an automatic run (section 6).
- A reading blocked by two versions is kept as an `owed` line and written after the choice as `stale`; one for a
  deleted fact is dropped (section 4).
- Narrowing is by the documents an item or finding cites, with no new link (section 7).
- Proposals (section 1): the automatic re-read of a finding with `facts.rerun` (and its Reviewed skip), and
  `ConfirmFact`.
- "Worse" is the three-step table in section 10, for fact-driven changes only.
- "Opened" is per PC (section 10).
- The core set is one derived-id record with the person's adds and removes kept (section 8).
