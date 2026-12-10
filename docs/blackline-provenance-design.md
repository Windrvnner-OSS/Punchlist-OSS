# Blackline provenance

## Recognition and pairing

A blackline, also called a redline, is a document that shows changes from one document to another. The relation
read recognizes comparisons from the document's description and other available evidence, including the original
path, file name, and dates. Code does not classify documents by name words or date patterns. The index does not
store extracted cover text.

The relation read uses meaning-ranked neighbours and all visible folder mates, as described in
[Documents and indexing](architecture.md#documents-and-indexing). It checks comparison side IDs against the
candidates shown in that batch and rechecks scope before saving the proposal. Later batches fill missing sides
without replacing earlier validated endpoints or assigning one draft to both sides. Conflicts are noted. A failed
read is not a negative result and does not erase a saved proposal.

[`cleanDrafts`](../src/backend/blacklines.ts) pairs a comparison only with its identified clean revised draft. It
never substitutes the family's current draft. Without an identified clean revised draft it is a standalone
comparison and can be read as secondary evidence. A comparison with no revised ID is eligible for another read
when a later round sees new documents.

## Own or unknown provenance

- **Own** means the revised and original IDs identify distinct clean drafts in the same effective family, after
  applying explicit links.
- **Unknown** means the comparison lacks that evidence. The comparison is secondary even if it has a clean
  revised draft and can be read with it.

An identified dependency does not become a standalone comparison just because the clean draft is missing on this
PC. Chat skips the comparison and names the missing clean draft unless its folder is closed (#1430).
Chat prompts omit the name and ID of a closed draft on either side of a comparison. Closed places do not supply
candidate metadata, and normal source visibility and presence checks still apply.

## Source treatment

Word tracked changes and pipelines A and B are unchanged. The clean draft remains the source of truth for the
deal's terms. A blackline is described to the model as a reading and cited with the reading tag. It cannot settle
an item or close a finding by itself, even when provenance is own. Unknown provenance does not establish that a
marked difference was a change made in this deal.

- **Checklist item:** a full check cannot settle an item from blackline citations alone. Quick checks do not
  apply this citation gate.
- **Finding raised by a check:** without a main source, the finding is not raised and the item needs evidence
  from a document of this deal.
- **Finding reassessed:** without a main source, the reassessment is not offered. The finding stays as written
  and the failure line gives the reason.
- **Finding re-checked:** the reply carries no citations and can only mark the finding for review. The model
  instructions explain the provenance rule.
- **Q&A draft:** a draft resting only on secondary sources is not offered. A reused earlier response still
  counts, but the model's addition needs a main source.
- **Chat answers:** comparisons are described as readings. Chat can still answer from secondary sources when
  the person asks about them and any identified clean dependency is available.

Where a main source is required, one qualifying citation passes that gate. The code does not judge whether it
supports every point.

Search ordering gives secondary sources at most two places ahead of ordinary documents. The rest follow
without being dropped. A known clean draft is read with or before its comparison where available.

## Pending PDFs and reports

With descriptions configured, a PDF without a successful relation read is temporarily secondary until the active
description or relation stage exhausts `limits.describeTries`. It is still searchable and eligible for description.
Decision: Exhaustion lifts pending treatment. A later eligible relation round can probe each exhausted document
once without renewing its budget. A successful relation read replaces pending treatment with the recorded result.
An unresolved comparison retries after a failure even when visible IDs have not changed. The failure leaves the
last successful proposal and roster intact (#434).

The report sweep excludes confirmed comparisons. For pending PDFs it excludes only the document from the sweep's
read candidates, not from family membership or earlier-draft sets. A change in pending status or comparison
recognition causes the scheduler to reconsider the document without deleting findings or edits. The deal's
document-read timer wakes the active stage after its back-off (#434).

## Verification

[Blackline tests](../tests/backend/blacklines.test.ts) cover confirmed comparisons, standalone results and pending
states. [Provenance tests](../tests/backend/blacklineAgainst.test.ts) exercise effective families and deal-scale
projection. [Name-invariance tests](../tests/backend/nameRules.test.ts) guard against reviving filename rules.
[Relation read tests](../tests/backend/relationRead.test.ts) exercise checked IDs, batching and retained failures
with model-service stand-ins. They verify the handling of a proposal, not model accuracy.
