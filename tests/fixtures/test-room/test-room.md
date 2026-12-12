# Family test room: how it was built

Purpose: measure document families (PR 2098, Task 8) on a room nobody built around our own answer key. Two public sources.
Everything is pinned: `bash tests/fixtures/test-room/fetch-test-room.sh <empty dir outside the repo>` rebuilds the room and checks every source file's sha256 against
`test-room-manifest.tsv` (path in room, source URL, sha256, kind). The answer key is `test-room-answer-key.json`.
Needs git, curl, python3 and LibreOffice (`soffice`). Set `SEC_USER_AGENT` to your own contact string for sec.gov.
The downloaded room is not committed. Build it outside the repo, or in a git-ignored folder.

## Part 1: Harvey LAB "media-recap" data room (2,600 files)
- Source: https://github.com/harveyai/harvey-labs, MIT license (repo README), commit `88864e665c5afe29f07e0a300a3757eca3a0480b`.
- Files: everything under `tasks/diligence/media-recap/documents/` (1,289 docx, 893 xlsx, 280 eml, 98 txt, 40 pptx),
  folders `1.0 ... 14.0` as shipped. The repo also holds 10 other rooms of 2,600 to 4,000 files each (`tasks/diligence/<name>/documents`).
- Fit: realistic numbered VDR tree, many same-form documents (per-country tax returns, per-entity consents) and big similar
  groups, so it tests false families and cost. It has almost no true revision series (33 numbered groups, 94 files, mostly split parts).
- Not used: AA-Briefcase full (private; only the 147-file Lite is public: artificialanalysis.ai/articles/aa-briefcase).

## Part 2: EDGAR revision series (54 filings, 17 companies, answer key)
- Source: SEC EDGAR, public domain. Quarter index https://www.sec.gov/Archives/edgar/full-index/2019/QTR2/form.idx.
- Picked: every company with one `S-1` and at least two `S-1/A` filings in 2019 Q2 (52); the first 17 for which 3 or 4
  filings had a main document of 150 KB to 1.8 MB. The main document of each filing is the largest .htm in the accession's
  `index.json`. URLs are in the manifest (kind `edgar-html-to-docx`); sha256 is of the downloaded HTML.
- Built: each HTML converted to Word with `soffice --convert-to docx`. Folder layout alternates by company so no single layout is
  assumed: odd ones `15.0 Registration Statements/<Company>/<date>/Prospectus <Company>.docx`; even ones
  `15.0 Registration Statements/<Company>/<Company> <form> <date>.docx`. For 6 companies the latest version is also
  converted to PDF beside its Word file (a Word/PDF rendition pair). Word and PDF conversions are not byte-reproducible, so
  they are checked by existence, not by hash.
- Answer key (`test-room-answer-key.json`): one family per company, versions ordered by filing date, `rendition` where a PDF
  copy exists. Truth is "same company, same registration, original and its amendments". It cannot show missed revisions
  across companies or revisions inside the Harvey room.

## Use
Create a deal whose folder is `<out>/room` (the Harvey tree and `15.0 Registration Statements` together: 2,660 files).
On a 4-core container the on-PC meaning model reads about 9 to 12 documents a minute, so a full run takes hours.
