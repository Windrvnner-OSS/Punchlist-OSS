import type { Cited } from './agentKit';
import { isTooLong } from './limits';
import { noted } from '../ports/errorNotes';
import type { DocRecord } from './documents';
import { list, pageSpanOf } from './lenient';
import { SECTION_PAGES, sectionRanges, type PageRange } from './pdfSections';
import { read } from './reportRead';
import type { ReadIssue, ReadLine, ReportKit } from './reportTypes';

/**
 * The same page, or range of pages, as the model counted it from 1 in a section of `length` pages, counted in the
 * whole report. A page outside the section is no page of the report, so it is left out for the check to refuse.
 */
function inWholeReport(page: unknown, before: number, length: number): unknown {
  const span = pageSpanOf(page);
  if (!span) return page;
  if (span.from < 1 || span.to < span.from || span.to > length) return undefined;
  return span.from === span.to ? span.from + before : `${span.from + before}-${span.to + before}`;
}

/** #49: A section's kit asks for its pages only, and its citations are counted back into the whole report's pages. */
export function sectionKit(k: ReportKit, section: PageRange): ReportKit {
  return {
    ...k,
    send: (rec, share, tier) => k.send(rec, share, tier, { dealId: k.dealId, rec, section }),
    fit: (text, cited, sent) => {
      const length = section.to - section.from + 1;
      const counted = (list(cited) as Cited[]).map((c) => ({
        ...c, page: inWholeReport(c.page, section.from - 1, length),
      }));
      return k.fit(text, counted, sent);
    },
  };
}

/** One issue once, where two sections raised it (the pages they share): by the finding that covers it, or by title. */
const issueKey = (issue: ReadIssue) => issue.finding ?? issue.covered ?? issue.title;

function joined(rec: DocRecord, lines: ReadLine[]): ReadLine {
  const issues = new Map<string, ReadIssue>();
  for (const issue of lines.flatMap((line) => line.issues)) {
    if (!issues.has(issueKey(issue))) issues.set(issueKey(issue), issue);
  }
  const unplaced = lines.reduce((total, line) => total + (line.unplaced ?? 0), 0);
  const [first] = lines;
  // What an earlier draft raised and this one does not is not known from a part of it, so nothing is dropped.
  return {
    doc: rec.docId, advisor: first.advisor, issues: [...issues.values()], sections: lines.length,
    ...(first.current ? { current: first.current } : {}), ...(unplaced ? { unplaced } : {}),
    ...(lines.some((line) => line.owe) ? { owe: lines.flatMap((line) => line.owe ?? []) } : {}),
  };
}

/** A section refused as too long ends the read like any read that could not finish; its refusal is kept. */
function tooLongIsNull(e: unknown, rec: DocRecord, section: PageRange): null {
  if (!isTooLong(e)) throw e;
  noted(e, `reading pages ${section.from}-${section.to} of ${rec.name}, which the service refused as too long`);
  return null;
}

/** Whether a report that a service refused as too long can be read in sections: a PDF of more pages than one holds. */
export const canReadInSections = (rec: DocRecord) => /\.pdf$/i.test(rec.name) && (rec.pages ?? 0) > SECTION_PAGES;

/**
 * Read a report a service refused whole, a section at a time. A section that could not finish ends the read: the
 * findings the earlier sections already wrote stand, and the next sweep reads the report again, as for any read that
 * did not finish. Each section's read lists the deal's findings as they are then, so an issue the pages two sections
 * share raise twice is covered by the finding the first wrote, not raised again.
 */
export async function readInSections(k: ReportKit, rec: DocRecord, before: ReadLine[], last: boolean) {
  const lines: ReadLine[] = [];
  for (const section of sectionRanges(rec.pages ?? 0)) {
    const got = await read(sectionKit(k, section), rec, before, last).catch((e) => tooLongIsNull(e, rec, section));
    if (got === null || got === 'lost') return got;
    // A section that is no report (a cover, a table of contents) does not decide for the sections that are one.
    if (got !== 'not') lines.push(got);
  }
  return lines.length ? joined(rec, lines) : 'not';
}
