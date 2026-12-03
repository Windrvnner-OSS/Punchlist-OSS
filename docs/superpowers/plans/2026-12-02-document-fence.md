# Document fence implementation plan

Use superpowers-executing-plans. See the document fence design under specs.

- [ ] Test fresh marker codes, name spoofing, and explicit transcript handling through the existing connector tests.
- [ ] Test fenced helper output and document summaries through the existing backend stand-ins, with 2,000+ ranked records.
- [ ] Run the focused tests and confirm the regressions fail.
- [ ] Generate codes inside asData, carry explicit transcript provenance, and fence document-derived prompt text.
- [ ] Document the treatment of source attachments and inline text in architecture.md.
- [ ] Run the focused tests again and request independent review.
- [ ] Run type-checking, lint, the touched Vitest files, and attribution. Commit only the fix and its tests.
