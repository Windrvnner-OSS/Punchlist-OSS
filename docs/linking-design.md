# Linking checklist items, findings, and questions

This design covers deferred checklist links and follow-up work on `Item.resolution` marks (#2).

See [architecture.md](architecture.md#checklist-items-and-links) for current behavior. Section numbers stay fixed
for code and test references.

## 3. Shared notes, check, and room files

Segment the shared document notes and check logs. Add room files for the review state in section 7. Each PC writes
`docs-<pc>-<deal>-<nnnn>.jsonl`, `checks-<pc>-<deal>-<nnnn>.jsonl`, and `rooms-<pc>-<deal>-<nnnn>.jsonl`.

- Identify each line by the SHA-256 of its exact text. Deduplicate by this key across files and conflict copies.
- Split each writer's files into numbered segments of about 1 MB. Read conflict copies of every segment.
- On incremental reads, keep the previous size, parsed lines, and last line's hash. Reread the whole segment if it
  shrank or the last line at the previous offset changed.
- Append to the local copy first. Refuse the append if the local write fails. Before appending and at each sync,
  check the shared segment against the local copy and restore missing lines with their original content.
- When indexing completes a data-room folder listing, write `listed: { folder, ids }`. Count a PC's sighting
  only while its latest complete listing for that folder includes it. A stale listing must not revive a withdrawal.
- Keep the files append-only.

## 4. Master checklist lists

- Ask for confirmation before importing a file older than the current list's source file.
- After a choice between list versions, list the items each deal got only from the set-aside version. Offer to
  turn off items with no mark or questions, with Undo. Preselect them except where a person reworded the item at
  import or turned it back on. Set `offBySwap` on items turned off this way.

## 5. A deal's items

- When adding or re-creating items, list existing turned-off items and offer to turn them on without re-creating
  them. A bring-in can turn on items with `offBySwap` from a choice between list versions (section 4).
- When undoing an addition, turn off only items created solely by that operation. Inspect the record's tips for an
  independent creation on another PC. Skip and list any item with a mark, question, or finding.
- Every write to `off`, including Undo, sets `onBy` to a fresh operation ID. Turning an item on requests a check.
  Use only check lines whose `onBy` matches one of the item's current tokens. If none match after turning it on,
  report "Turned on again · not checked since."
- Show the mark and linked questions for a turned-off item in CLI output, including links added on another PC
  before it read the turn-off.

## 6. Links between items, questions, and findings

- Offer to move a question's item link to another item, with Undo, so it can serve a reworded item.
- Once a check line names a finding, leave the item out of the first pass and rechecks. Review a closed finding
  through the closed-finding check.
- If a finding exists for an item but its check line is missing, write the reference for an open or conflicted
  finding. If the earlier finding was closed and the check finds a problem, raise a new finding that cites the
  closed one. If the earlier finding was deleted, suppress the new finding.
- Give Reassess the responses to questions linked to the finding's item as well as its own questions.

## 7. Review state for a mark

Keep review state alongside the mark. The mark itself uses the existing `Item.resolution` shape: resolved with
one source, or not resolved with a reason. Clear and Undo use the existing item operation.

- A room is the sorted set of IDs of the documents present when the mark was made or reconfirmed. Share each
  distinct set once per deal in the room files (section 3). A document absent from this set is new when present.
  If the room is missing on this PC, report that the mark's reviewed documents are still syncing.
- A fingerprint identifies the marked item version and the review basis, including its source or reason and the
  linked and cited responses shown. Use it to match check and review results to that basis. Tie outstanding
  review concerns to the current mark. Reconfirmation acknowledges only the concerns it lists, so a concurrent
  review can still surface a concern the person did not see. Clear ends the mark's review state. Undo restores
  the review state of the mark it restores.
- Reconfirmation uses one reading of the mark, responses, room, and outstanding concerns. Refuse it if the item
  or a response changed during selection. Documents that arrive during selection still count as new. When a
  person replaces a citation, keep the review coverage for documents already reviewed.
- Acknowledge a disagreement by writing `kept: { item, line }` in the shared check log. Suppress that line's
  disagreement note without changing the mark.

## 9. Ordering check lines

- Every check line about an item carries `after`, the keys of the current lines for that item visible to the
  writer (section 3), and the `onBy` token under which it ran (section 5). It also carries the fingerprint of
  any mark it read (section 7).
- Current lines are those with no successor. Use their common result when they agree. When they disagree, report
  "Checks on two PCs disagree" and show both results. For an unmarked item, use the most cautious result:
  finding, gap, not settled, then satisfied. For a marked item, show the disagreement beneath the mark.
- Use `after` for ordering. Read existing lines with the current ordering rules until they have successors.

## 10. Mark follow-up in CLI output

Show follow-up in `items --standing` and give the item ID and any affected question or document IDs.

- Show "The latest check disagrees" under a mark when a current check line for its fingerprint reports the
  opposite result. For a document-backed resolved mark, show the check's unmet need. For a not-resolved mark,
  show where the check found it met. Offer to acknowledge the line (section 7), clear the mark, or use the check's
  citation where applicable.
- Show "Needs a look" and list all outstanding reasons for a resolved mark: a cited document is gone or unavailable
  on this PC, a cited or linked response changed or was withdrawn, a cited question was deleted, a linked response
  arrived, the room is missing, or a review raised a concern. List unreviewed new documents as "New documents since
  this was resolved" and offer **Review them** (section 11).
- Offer **Still resolved** to reconfirm the displayed basis, or use `mark items` with another source or a
  not-resolved reason. For a not-resolved mark, show new or changed linked responses as possible sources.
- Show a competing version of the item or a relevant question and direct the person to choose a version
  (section 15). Keep any open finding visible above the mark.

## 11. On-demand document reviews

- **Review them** reviews one item. **Review all** reviews the deal's items with pending documents. Both run in
  the deal's turn on this PC, can be stopped, and yield to the first pass.
- Group pending item and new-document pairs by document for the standard model. Give it each item's mark basis,
  including the response, note, or cited quote as applicable. Batch by `limits.docsPerCall` and at most 120 pairs
  per call. Estimate the call count from the pairs before **Review all**.
- Ask for one verdict per pair in document order: N for no change, M for may change, or U for unsure. Require a
  reason for M or U and show both as concerns. Write complete results as they arrive. Keep missing pairs pending.
- Write one `review: { item, fp, docs, verdicts, why }` line per call and item. Use a no-change result to cover
  the reviewed document for that fingerprint. Show pending concerns under the mark (sections 7 and 10).
- List documents this PC cannot open and review the rest.
- Claim pairs before each call with `reviewing: { pairs, until }`, one hour ahead. Write `released: { pairs }`
  when a call ends or a run stops, including pairs omitted from the reply. Other PCs report and skip live claims
  with a ten-minute margin for clock differences.

## 12. Counts

Extend the `items --standing` counts using the existing standing kinds (`finding`, `gone`, `gap`, `open`,
`person`, `satisfied`). Count each active item once.

- A resolved mark awaiting review or reconfirmation counts as `gap` until the follow-up is settled
  (sections 7 and 10). A disagreement note alone leaves the standing unchanged. The finding result takes priority.
- Competing versions of `off` count as active and to resolve. For other competing versions (section 10),
  count an otherwise `satisfied` or `person` item as `gap`. Keep the other standing kinds.
- An item turned on again without a current check line counts as `open` (section 5). For competing check lines,
  count the standing derived from section 9.
- Report how many items have each kind of disagreement separately from the standing counts.

## 13. Remaining actions

- When a response is added, changed, withdrawn, or deleted, leave the mark in place and report any follow-up
  under it (section 10). Require reconfirmation before a stale mark can settle questions through `close settled`.
  Extend `hear` to check a response against its linked gap using the `check answers` workflow.
- Make checklist import one journal entry for the list and all affected deals. For grouped operations, retain the
  child kind, ID, expected state, and inverse. Write and prune the entry as a batch, keeping batches younger
  than a day intact. Undo each unchanged child and name the ones that changed, subject to the item safeguards
  in sections 4 and 5.
- **Review all** appends check-log lines and has no Undo (section 11).

## 14. A check from a conversation

- Before running, confirm the item, the named documents and their folders, and the cost. If a named document is
  unindexed or unavailable on this PC, report it and wait.
- Read the named documents first and include all of them. Also read the documents and citations from the latest
  check and the ordinary document selection, using as many calls as needed.
- Report met only when a call supplies a citation and no call raises a finding. Otherwise use the weakest result
  and list each call's result.
- Write a separate `talk` line to the check log. Show the latest conversation check beside the item in
  `items --standing`. Leave the ordinary check result and progress counts intact. Offer its citation for
  `mark items` when the conversation check finds the item met.

## 15. Competing versions

For checklist items and lists, show the differing content fields and their sources when listing competing versions.
Preview the choice and ask for confirmation before applying it.

## 16. Other parts

- Export a deal's items with their standing and their marks, including the source or reason. List turned-off items
  separately.
- Rename the history kind for a choice between versions from `resolved` to `chosen`.
- Include the record reference in repository refusal messages.
- Record the finding's version IDs when an update mark is owed. If a descendant version contains a person's
  reassessment or a manual change to `updated`, record the owed mark as paid without rewriting the finding.
  Otherwise pay it by writing the mark. Record the payment as `written` or `reassessed`.

## 17. Tests

- Add end-to-end scenarios for these deferred paths using the host's store composition, real temporary deal
  files, two PCs with a shared folder, a stand-in model, and a restart.
- Cover a replaced last-read line, a closed finding with a new problem, competing checks under a mark,
  acknowledgement, response reconfirmation, document review and sync, and re-creation and Undo across PCs.
- Check that attachments stay present while their shared file is present, even when the PC that attached them
  leaves. Check that each active item counts once (section 12) and that competing fields are listed (section 15).
