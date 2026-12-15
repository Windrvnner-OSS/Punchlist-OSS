import type { Sent } from './agentKit';
import { sameDoc } from './agentBatches';
import { withEarlierCoverage } from './agentRun';
import type { WorkbookPage } from './modelWorkbook';

/**
 * A turn attaches one file for a workbook, so a second sheet or range read of it in the same turn is joined to the
 * first page: both texts are sent, every cell either shows stays citable, and no one rectangle is the page's range.
 */
export function joinedPages(earlier: WorkbookPage, page: WorkbookPage): WorkbookPage {
  const covered = withEarlierCoverage(earlier, page) ?? page;
  const remaining = [...earlier.remaining, ...page.remaining];
  const unique = remaining.filter((item, at) => remaining.findIndex((other) => sameRectangle(other, item)) === at);
  const { range: _separate, ...rest } = covered;
  const text = `${earlier.text}\n\n${page.text}`;
  return { ...rest, text, remaining: unique, partial: earlier.partial || page.partial };
}

const sameRectangle = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** this turn's earlier attachments without the workbooks `mine` reads again, and `mine` with their pages joined */
export function joinReads(kept: Sent[], mine: Sent[]): { kept: Sent[]; mine: Sent[] } {
  const joined = mine.map((doc) => {
    const earlier = kept.find((sent) => sameDoc(sent, doc))?.workbook;
    return earlier && doc.workbook ? { ...doc, workbook: joinedPages(earlier, doc.workbook) } : doc;
  });
  const again = (sent: Sent) => joined.some((doc) => sameDoc(doc, sent) && doc.workbook && sent.workbook);
  return { kept: kept.filter((sent) => !again(sent)), mine: joined };
}
