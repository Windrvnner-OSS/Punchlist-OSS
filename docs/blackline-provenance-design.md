# Blackline provenance

## Recognition and pairing

A blackline, also called a redline, shows changes from one document to another. Family settlement checks nominated
PDF and Word comparisons against text, page coverage, readable change markup and available document evidence.
Unclear candidates can go to a checked bulk slice. Unsupported sides stay unknown and unresolved candidates stay
separate. The index stores no extracted cover text.

Full and changed-pages-only comparisons attach separately to the verified side pair. Word and PDF copies with
verified matching scope and sides can be alternate renditions. The original is the draft compared against.
The verified clean later draft is the reading dependency. With the original unknown, a comparison can attach to
the sole verified later draft. A verified standalone comparison can be read as secondary evidence.

A verified comparison backs the latest version only when its later side is demonstrably newer and the room has
no clean rendition of that side. A possible clean match still under review leaves absence unverified. Verified
full backing supplies the last complete version. Changed-pages-only backing marks latest as partial and keeps
the preceding complete version when known. When both scopes are verified, full backs latest and changed pages
remain a separate attachment.

## Own or unknown provenance

- **Own** means verified original and later sides belong to the same effective room family after explicit links.
  The later side can be a verified comparison-backed version.
- **Unknown** applies when either side or their family relationship is unverified. The comparison is secondary.

Chat skips a comparison and names its missing clean later dependency unless that draft's folder is closed (#1430).
For verified backing, the model gets the readable original first where permitted, labelled as original, with the
scope and absence of clean later text identified. Closed material stays out of prompts. An unavailable original
does not invalidate verified backing.

## Source treatment

Word tracked changes are fact. Pipelines A and B use the clean draft as the source of truth for the deal's terms.
A blackline is a reading and keeps the reading tag and its actual source ID and page in citations. A reading alone
cannot settle an item or close a finding, even with own provenance. Unknown provenance leaves the origin of the
marked changes unverified.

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

Comparison backing is ineligible as a main source for raised or reassessed findings, even with own provenance.
Re-check instructions also exclude backing as qualifying evidence. Where a main source is required, one
qualifying citation passes that gate.

Search ordering gives secondary sources at most two places ahead of ordinary documents. The rest follow
without being dropped. A known clean draft is read with or before its comparison where available.

## Pending PDFs and reports

With descriptions configured, a PDF without a successful relation read is temporarily secondary until the active
description or relation stage exhausts `limits.describeTries`. It is still searchable and eligible for description.
Decision: Exhaustion lifts pending treatment. A later eligible relation round can probe each exhausted document
once without renewing its budget. A successful relation read replaces pending treatment with the recorded result.
An unresolved comparison retries after a failure even when visible IDs have not changed. The failure leaves the
last successful proposal and roster intact (#434).

The report sweep admits verified backing for the current version and records its issues with reading provenance.
Other comparisons stay out of the sweep. Reconciliation retains older issues outside verified partial coverage.
Pending PDFs stay in family membership and earlier-draft sets while deferred from sweep reads. A change in pending
status or comparison recognition makes the scheduler reconsider the document and preserve findings and edits.
The deal's document-read timer wakes the active stage after its back-off (#434).

## Verification

[Blackline tests](../tests/backend/blacklines.test.ts) cover confirmed comparisons, standalone results and pending
states. [Provenance tests](../tests/backend/blacklineAgainst.test.ts) exercise effective families and deal-scale
projection. [Name-invariance tests](../tests/backend/nameRules.test.ts) guard against reviving filename rules.
[Relation read tests](../tests/backend/relationRead.test.ts) exercise checked IDs, batching and retained failures
with model-service stand-ins. They verify the handling of a proposal, not model accuracy.
