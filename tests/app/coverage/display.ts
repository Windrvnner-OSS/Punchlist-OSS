import type { CoverageRow } from './types';
import { display2 } from './display2';

const firstHalf: CoverageRow[] = [
  {
    id: 'display#1',
    what: 'The deals rail lists my deals grouped Live, Monitor, Pitch and Closed, newest first.',
    command: 'deals',
  },
  {
    id: 'display#2',
    what: 'List all deals in the shared folder and whether each is joined.',
    command: 'deals',
  },
  {
    id: 'display#3a',
    what: 'List my deals.',
    command: 'deals',
  },
  {
    id: 'display#4',
    what: 'Read target, side, milestone, indexing state and the folder count.',
    command: 'deals',
  },
  {
    id: 'display#5a',
    what: 'The overview shows a deal\'s Structure, Sector and Technology values.',
    command: 'deals',
  },
  {
    id: 'display#5b',
    what: 'The overview offers the firm\'s checklist lists, with item counts, as the choices for those fields.',
    command: 'status',
  },
  {
    id: 'display#6a',
    what: 'The overview shows findings counts: total, open, closed and may be out of date.',
    command: 'findings',
  },
  {
    id: 'display#6b',
    what: 'The overview shows question counts: open, answered and closed.',
    command: 'questions',
  },
  {
    id: 'display#7',
    what: 'The overview checklist bar counts items as flagged, gap, not settled, satisfied, set by a person, '
      + 'finding deleted, turned off and off with an open finding.',
    command: 'items',
  },
  {
    id: 'display#8',
    what: 'The check line shows the last check date, items left out, an unfinished or disagreeing check, '
      + 'items not yet checked, and who is checking or when it retries.',
    command: 'status',
  },
  {
    id: 'display#9',
    what: 'The overview lists gaps in the documents and what would settle each.',
    command: 'gaps',
  },
  {
    id: 'display#10',
    what: 'The overview shows each folder\'s indexed and read progress, copies counted once and where else it is.',
    command: 'status',
  },
  {
    id: 'display#11a',
    what: 'Folders that are not on this PC or hold no files show a notice.',
    command: 'status',
  },
  {
    id: 'display#11b',
    what: 'A folder notice offers to locate the folder on this PC.',
    command: 'locate folders',
  },
  {
    id: 'display#12',
    what: 'The deal pages show where indexing stopped, why, and whether it is waiting to retry.',
    command: 'status',
  },
  {
    id: 'display#13a',
    what: 'The findings list groups rows by workstream with a heading and count, listing those to update first, '
      + 'with its filters.',
    command: 'findings',
  },
  {
    id: 'display#13b',
    what: 'A finding row shows a Two versions mark.',
    command: 'findings',
  },
  {
    id: 'display#13c',
    what: 'A finding row shows that a deleted finding can be restored.',
    command: 'deleted',
  },
  {
    id: 'display#14',
    what: 'The finding detail shows title, workstream, who raised it and when, review, status, note, body, '
      + 'sources and pages, why it may be out of date, and issues lists.',
    command: 'findings',
  },
  {
    id: 'display#15',
    what: 'The finding detail shows who closed it and when, its last event, and the previous version with '
      + 'its date and reviewer.',
    command: 'history',
  },
  {
    id: 'display#16',
    what: 'A finding in two versions shows each version\'s author, PC, time and data side by side.',
    command: 'conflicts',
  },
  {
    id: 'display#17',
    what: 'A finding shows its linked checklist item and the questions asked about it.',
    command: 'findings',
  },
  {
    id: 'display#18',
    what: 'List deleted findings and questions with who, when, snapshot and copies per PC, '
      + 'and removable issues lists.',
    command: 'deleted',
  },
  {
    id: 'display#19',
    what: 'The Q&A grid shows every question column: number, text, asked by, received, workstream, priority, '
      + 'status, response, responder, date, waiting draft and imported cells.',
    command: 'questions',
  },
  {
    id: 'display#20a',
    what: 'A question row shows a Two versions mark when two PCs changed it.',
    command: 'questions',
  },
  {
    id: 'display#20b',
    what: 'A question row marks cells where the app\'s value and the log\'s value were both kept.',
    command: 'questions',
  },
  {
    id: 'display#21a',
    what: 'A question row shows a Changed mark when the log changed it and it has not been seen.',
    command: 'questions',
  },
  {
    id: 'display#21b',
    what: 'A question row shows a Same number mark when two questions share a number.',
    command: 'questions',
  },
  {
    id: 'display#21c',
    what: 'Opening a changed question marks it seen for the person.',
    command: 'mark questions',
  },
  {
    id: 'display#22',
    what: 'Read counts of open, answered, closed, changed and two-version questions.',
    command: 'questions',
  },
  {
    id: 'display#23',
    what: 'The question detail shows who last changed it.',
    command: 'history',
  },
  {
    id: 'display#24',
    what: 'The question detail shows draft state, a stale draft and the draft\'s source citations.',
    command: 'questions',
  },
  {
    id: 'display#27',
    what: 'Read the log file, its folder, the last update and the archive.',
    command: 'deals',
  },
  {
    id: 'display#28',
    what: 'The checklist list shows item text, standing mark, list, section and subsection headings, who closed '
      + 'a raised finding, the source preview and asked questions.',
    command: 'items',
  },
  {
    id: 'display#29',
    what: 'The checklist shows turned-off items and the findings raised on them.',
    command: 'items',
  },
  {
    id: 'display#30',
    what: 'Read checklist item sources and quote, gap searches, unread documents, why it was not '
      + 'checked, and when it was checked.',
    command: 'items',
  },
  {
    id: 'display#31a',
    what: 'Read whether the checklist item’s finding was deleted.',
    command: 'deleted',
  },
  {
    id: 'display#31b',
    what: 'Restore a deleted finding for a checklist item.',
    command: 'restore findings',
  },
  {
    id: 'display#32a',
    what: 'Read which open questions are settled and which are left and why.',
    command: 'close settled',
  },
  {
    id: 'display#32b',
    what: 'Read which gaps and findings have no question.',
    command: 'add unresolved',
  },
  {
    id: 'display#33',
    what: 'Read documents and pages cited by a question or finding.',
    command: 'questions',
  },
  {
    id: 'display#34',
    what: 'A document shows every other folder it is also in.',
    command: 'docs',
  },
  {
    id: 'display#35',
    what: 'List a document\'s drafts with date, folder, newest, current and gone.',
    command: 'families',
  },
  {
    id: 'display#36a',
    what: 'The source viewer shows the cited PDF page with its page count.',
    command: 'read pages',
  },
  {
    id: 'display#37',
    what: 'The source viewer shows the cited spreadsheet cells with headings, alignment and the cited cell marked.',
    command: 'read sheets',
  },
  {
    id: 'display#38',
    what: 'The source viewer shows loading, missing and failed states with a message and Retry.',
    command: 'read files',
  },
  {
    id: 'display#39',
    what: 'A source shows a cached mark.',
    command: 'docs',
  },
];

export const display: CoverageRow[] = [...firstHalf, ...display2];
