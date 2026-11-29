# Blackline provenance (core documents, part 3)

Status: built. This is part 3 of the [core-documents design](core-documents-design.md) (section "Parts"). It is the design behind that document's section "Blackline provenance".

## The rule

A redline (also called a blackline: a document that shows the changes from one document to another) is read, but it is a main source for findings, Q&A, or anything else only when it is shown to be against this deal's own earlier draft. Otherwise it is hard to tell apart from this deal's own terms, because its deleted wording may belong to some other document.

No rule here reads a folder name or guesses at one. A document's folder and file name are compared as written.

## What was already built

Much of this was already built for every blackline (see "Tracked changes and blacklines" in [decisions.md](decisions.md#documents-and-indexing)). A blackline recognized from its name and the files around it is:
- read only together with, or after, its clean draft, which is the truth for the deal's terms ([`withClean`](../src/backend/ai.ts));
- told to the model as the model's reading, never as fact ([`blacklineLine`](../src/backend/ai.ts));
- cited with the "reading" tag ([`fit`](../src/backend/ai.ts)), and a checklist item whose only citations carry it is never settled ([`check`](../src/backend/ai.ts)); it never closes a finding by itself (same decision).

## Rules not used, and why

- **Capitalized names after "compared to" or "vs"** would flag this deal's own blacklines.
- **Other deals' names** depend on which deals a person has and how far start-up has loaded them (startup in [architecture.md](architecture.md#storage-shared-between-pcs)), so people would get different answers.
- **Documents several other deals hold** (`SHARED_BY`, `ai.ts`): with four deals made from one data room, `alsoIn` drops every document 3 others hold ([`alsoIn`](../src/backend/ai.ts)), so the whole room would be called foreign; and it depends on loaded deals.
- **"A vs B" with different first words** would make "Budget vs Actual Q3.pdf" and "Doe vs Roe judgment.pdf" into blacklines, against the cases in [`blacklines.test.ts`](../tests/backend/blacklines.test.ts).
- **Folder names** are not read: a blackline's original is compared with its clean draft by name and path as written.

## Reused

- `blacklines.ts`: `isBlackline`, `cleanDrafts` (clean, unclear or standalone), and the name forms "A Redline to B" and "A vs B" (`wants`, `VS`). A blackline whose name finds no clean draft stands alone; a file that only shares a word of its name no longer makes it unclear.
- `families.ts`: drafts in sibling dated folders and versions in one folder with an explicit mark; `roomPath`.
- The "reading" tag, its chip and tooltip ([`ResearchView`](../src/ui/research.tsx)), and the rule in [`check`](../src/backend/ai.ts).
- [`blacklineLine`](../src/backend/ai.ts) and the listing lines in [`send`](../src/backend/ai.ts).
- The parent design's cap of two places in any pick for a source that is never a main one.

## New

### A. What a blackline was compared against

`againstOf` uses names and folders. The original is B in "A Redline to B", "A blackline against B" or "A vs B".
When the filename gives no original, its provenance is unknown. Extracted cover text is not saved or used (#434).

It returns one of two answers:
- **Own:** it has a clean draft, and the original is a draft of the same document: in the clean draft's family, or its name is the clean draft's once version marks, dates, "executed", blackline words and bracket characters (never the words inside them) are taken off. "SPA v3 Redline to SPA v2" beside "SPA v3.docx": own.
- **Not known:** anything else, including "SPA redline.pdf" without a named original, a standalone or unclear blackline, and an original named differently from the clean draft.

### B. Never a main source

A **secondary source** is a blackline that is not known to be against this deal's own draft. An own blackline keeps the existing blackline rules exactly ("Tracked changes and blacklines" in decisions.md). A citation of a blackline keeps "reading".
- **Checklist item:** settled only with at least one citation of a document of this deal that is not a blackline (the rule in [`check`](../src/backend/ai.ts)). Quick checks, which skip that rule, are unchanged.
- **Finding raised by a check:** one with no citation of this deal's own documents is not raised; the item is left "more", needing "a document of this deal that shows it", as a blackline-only item already is.
- **Finding reassessed:** a reassessment with no citation of this deal's own documents is not offered; the finding stays as written, with the reason in the failure line reassess already shows ([`reassess`](../src/backend/ai.ts)).
- **Finding re-checked:** its reply carries no citations, and it only marks the finding for a person to look at ([`verify`](../src/backend/ai.ts), [`mark`](../src/backend/ai.ts)). The rule goes in what the model is told (C).
- **Q&A draft:** secondary citations do not count toward "a draft rests on a document it cites"; a draft resting only on them is "none". A reused earlier response still counts, but the model's own paragraph after it is added only when it cites a document of this deal that is not secondary ([`draft`](../src/backend/ai.ts)).
- **Chat answers:** secondary sources are tagged and the model is told, but it still answers from them, since a person may ask about a comparison on purpose.

One citation of this deal's own documents is enough to pass; the app does not check that it backs each point, which would take a model's judgment.

Every secondary source takes at most two places in any pick (the parent design's cap), after the clean documents of its family where it has one, so 100 or more blacklines never crowd this deal's documents out of a call.

### C. What the model is told

`blacklineLine` gains the result of (A). Each document is named by its id (its docId, #1162), written `<id>` here:
- **Own:** "a comparison of two drafts".
- **Not known:** "<id> compares its clean draft with another document, which may or may not be an earlier draft of this deal. Do not report a difference as a change made in this deal unless a draft of this deal shows it."

### D. Unclear blacklines

A blackline whose name finds more than one possible clean draft, even with its folder path, stays out of every choice, as before ([`ranked`](../src/backend/ai.ts)). A blackline misread is a far greater risk than one missed.

### E. Speed

[`cleanOf`](../src/backend/ai.ts) and `againstOf` are kept per deal and worked out again only when the deal's documents change.

## Changes to decisions

- "Tracked changes and blacklines" ([decisions.md](decisions.md#documents-and-indexing)) is edited in place: a blackline that cannot be told to be against this deal's own earlier draft is never by itself the source of a settled item, a raised or reassessed finding, or a Q&A response.
- "Core documents" ([decisions.md](decisions.md#documents-and-indexing)) is replaced by the core-documents design; this part adds that secondary sources are never core. A blackline is not a draft, so this does not go against including a draft whose kind is unclear.

## Acceptance criteria

Tested on the repo's realistic names and the generated 1,779-file data room, with blacklines placed as a deal team would place them:
- **Own:** "SPA v3 Redline to SPA v2.pdf" beside "SPA v3.docx", or "Project Datum SPA v4 vs Project Datum SPA v3.pdf" beside the v4 file.
- **Unknown:** "PPA redline.pdf", a blackline in a dated draft folder whose filename does not identify the original, and a blackline whose original carries a status word other than "executed" ("CA Redline to CA signed").
- **This deal's own, not blacklines:** "Budget vs Actual Q3.pdf" beside "Budget.xlsx", "Landlord vs Tenant dispute summary.pdf" beside "Landlord.pdf".
- A document in a folder called Precedents is an ordinary document: it can be a family member and a blackline's clean draft.
- A checklist item, a raised finding, a reassessment and a Q&A draft citing only a secondary source are not settled, raised, offered or drafted; with one of this deal's documents cited beside it, they are. An own blackline behaves exactly as before.
- Same inputs give the same results on every PC.
- At 2,000+ documents with 100+ blacklines, `cleanDrafts` with `againstOf` take under a second once per change of the deal's documents, and nothing per pick.

## Decided

- In the chat, secondary sources are tagged and the model is told, but it still answers from them.
- Unclear blacklines stay unread (D).
