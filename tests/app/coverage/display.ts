import type { CoverageRow } from './types';
import { display2 } from './display2';

// What each screen shows, and the public command that returns it.
const firstHalf: CoverageRow[] = [
  {
    id: 'display#1',
    what: 'The deals rail lists my deals grouped Live, Monitor, Pitch and Closed, newest first.',
    command: 'deals',
    step: 'public',
  },
  {
    id: 'display#2',
    what: 'The add-deal dialog lists every deal in the shared folder, marking the ones already in my deals.',
    command: 'deals',
    step: 3,
    gap: 'the available flag listing every shared deal with membership and closed marks',
  },
  {
    id: 'display#3a',
    what: 'The home screen lists my deals.',
    command: 'deals',
    step: 'public',
  },
  {
    id: 'display#3b',
    what: 'The home screen rotates example prompts.',
    step: 'display',
    reason: 'Static example text that the rebuilt window chooses; it carries no deal data.',
  },
  {
    id: 'display#4',
    what: 'The deal header shows target, side, milestone, indexing state and the folder count.',
    command: 'deals',
    step: 'public',
  },
  {
    id: 'display#5a',
    what: 'The overview shows a deal\'s Structure, Sector and Technology values.',
    command: 'deals',
    step: 'public',
  },
  {
    id: 'display#5b',
    what: 'The overview offers the firm\'s checklist lists, with item counts, as the choices for those fields.',
    command: 'status',
    step: 3,
  },
  {
    id: 'display#6a',
    what: 'The overview shows findings counts: total, open, closed and may be out of date.',
    command: 'findings',
    step: 'public',
  },
  {
    id: 'display#6b',
    what: 'The overview shows question counts: open, answered and closed.',
    command: 'questions',
    step: 'public',
  },
  {
    id: 'display#7',
    what: 'The overview checklist bar counts items as flagged, gap, not settled, satisfied, set by a person, '
      + 'finding deleted, turned off and off with an open finding.',
    command: 'items',
    step: 3,
    gap: 'the by-a-person, finding-deleted and two-versions standings, and the standing filter with its counts',
  },
  {
    id: 'display#8',
    what: 'The check line shows the last check date, items left out, an unfinished or disagreeing check, '
      + 'items not yet checked, and who is checking or when it retries.',
    command: 'status',
    step: 3,
  },
  {
    id: 'display#9',
    what: 'The overview lists gaps in the documents and what would settle each.',
    command: 'gaps',
    step: 'public',
  },
  {
    id: 'display#10',
    what: 'The overview shows each folder\'s indexed and read progress, copies counted once and where else it is.',
    command: 'status',
    step: 3,
  },
  {
    id: 'display#11a',
    what: 'Folders that are not on this PC or hold no files show a notice.',
    command: 'status',
    step: 3,
  },
  {
    id: 'display#11b',
    what: 'A folder notice offers to locate the folder on this PC.',
    command: 'locate folders',
    step: 'public',
  },
  {
    id: 'display#12',
    what: 'The deal pages show where indexing stopped, why, and whether it is waiting to retry.',
    command: 'status',
    step: 3,
  },
  {
    id: 'display#13a',
    what: 'The findings list groups rows by workstream with a heading and count, listing those to update first, '
      + 'with its filters.',
    command: 'findings',
    step: 3,
    gap: 'the grouped order, the status, workstream and reviewed filters, and the counts a tab shows',
  },
  {
    id: 'display#13b',
    what: 'A finding row shows a Two versions mark.',
    command: 'findings',
    step: 3,
    gap: 'the two-versions mark on each row',
  },
  {
    id: 'display#13c',
    what: 'A finding row shows that a deleted finding can be restored.',
    command: 'deleted',
    step: 3,
  },
  {
    id: 'display#14',
    what: 'The finding detail shows title, workstream, who raised it and when, review, status, note, body, '
      + 'sources and pages, why it may be out of date, and issues lists.',
    command: 'findings',
    step: 'public',
  },
  {
    id: 'display#15',
    what: 'The finding detail shows who closed it and when, its last event, and the previous version with '
      + 'its date and reviewer.',
    command: 'history',
    step: 3,
  },
  {
    id: 'display#16',
    what: 'A finding in two versions shows each version\'s author, PC, time and data side by side.',
    command: 'conflicts',
    step: 3,
  },
  {
    id: 'display#17',
    what: 'A finding shows its linked checklist item and the questions asked about it.',
    command: 'findings',
    step: 'public',
  },
  {
    id: 'display#18',
    what: 'The deleted dialog lists deleted findings and questions with who, when, snapshot and copies per PC, '
      + 'and removable issues lists.',
    command: 'deleted',
    step: 3,
  },
  {
    id: 'display#19',
    what: 'The Q&A grid shows every question column: number, text, asked by, received, workstream, priority, '
      + 'status, response, responder, date, waiting draft and imported cells.',
    command: 'questions',
    step: 'public',
  },
  {
    id: 'display#20a',
    what: 'A question row shows a Two versions mark when two PCs changed it.',
    command: 'questions',
    step: 3,
    gap: 'the two-versions mark on each row',
  },
  {
    id: 'display#20b',
    what: 'A question row marks cells where the app\'s value and the log\'s value were both kept.',
    step: 3,
    ruling: 'A cell changed in both the app and the log takes the log\'s value and keeps the app\'s aside.',
  },
  {
    id: 'display#21a',
    what: 'A question row shows a Changed mark when the log changed it and it has not been seen.',
    command: 'questions',
    step: 3,
    gap: 'the changed mark on each row and the changed status filter',
  },
  {
    id: 'display#21b',
    what: 'A question row shows a Same number mark when two questions share a number.',
    command: 'questions',
    step: 3,
    gap: 'the same-number mark on each row',
  },
  {
    id: 'display#21c',
    what: 'Opening a changed question marks it seen for the person.',
    command: 'mark questions',
    step: 2,
    gap: 'the seen value',
  },
  {
    id: 'display#21d',
    what: 'A row shows when it falls outside the current filter.',
    step: 'display',
    reason: 'View state of the open list; a command call has no earlier filter to fall outside.',
  },
  {
    id: 'display#22',
    what: 'The Q&A filter tabs show counts of open, answered, closed, changed and two-version questions.',
    command: 'questions',
    step: 3,
    gap: 'the counts for every status tab returned with the list, including changed and versions',
  },
  {
    id: 'display#23',
    what: 'The question detail shows who last changed it.',
    command: 'history',
    step: 3,
  },
  {
    id: 'display#24',
    what: 'The question detail shows draft state, a stale draft and the draft\'s source citations.',
    command: 'questions',
    step: 'public',
  },
  {
    id: 'display#25',
    what: 'The Q&A screen keeps unsent typed responses and the held text while a person edits.',
    step: 'display',
    reason: 'Unsent typed text stays in the window until the person sends it.',
  },
  {
    id: 'display#26',
    what: 'The resolve screen shows, per field, the log\'s value beside the app\'s kept value for a question.',
    step: 2,
    ruling: 'The log\'s value wins and the app\'s earlier value is kept aside, so there is no resolve screen.',
  },
  {
    id: 'display#27',
    what: 'The Q&A log header shows the log file, its folder, the last update and the archive.',
    command: 'deals',
    step: 'public',
  },
  {
    id: 'display#28',
    what: 'The checklist list shows item text, standing mark, list, section and subsection headings, who closed '
      + 'a raised finding, the source preview and asked questions.',
    command: 'items',
    step: 3,
    gap: 'the by-a-person, finding-deleted and two-versions standings, closed by, and the standing filters',
  },
  {
    id: 'display#29',
    what: 'The checklist shows turned-off items and the findings raised on them.',
    command: 'items',
    step: 'public',
  },
  {
    id: 'display#30',
    what: 'The checklist item pane shows sources and quote, gap searches, unread documents, why it was not '
      + 'checked, and when it was checked.',
    command: 'items',
    step: 'public',
  },
  {
    id: 'display#31a',
    what: 'The checklist item pane shows that its finding was deleted.',
    command: 'deleted',
    step: 3,
  },
  {
    id: 'display#31b',
    what: 'The checklist item pane offers Restore it for a deleted finding.',
    command: 'restore findings',
    step: 'public',
  },
  {
    id: 'display#32a',
    what: 'The close-settled dialog shows which open questions are settled and which are left and why.',
    command: 'close settled',
    step: 5,
    gap: 'the left-out rows and the reason each is left',
  },
  {
    id: 'display#32b',
    what: 'The add-unresolved dialog shows which gaps and findings have no question.',
    command: 'add unresolved',
    step: 5,
    gap: 'retrying points whose question could not be phrased',
  },
  {
    id: 'display#33',
    what: 'Reading mode lists the documents cited by a question or finding, with per-page buttons.',
    command: 'docs',
    step: 3,
    gap: 'the documents a question or finding cites, with their pages',
  },
  {
    id: 'display#34',
    what: 'A document shows every other folder it is also in.',
    command: 'docs',
    step: 3,
    gap: 'every folder place of a document',
  },
  {
    id: 'display#35',
    what: 'The drafts menu shows a document\'s drafts with date, folder, newest, current and gone.',
    command: 'families',
    step: 3,
    gap: 'a lookup by document and each draft\'s date',
  },
  {
    id: 'display#36a',
    what: 'The source viewer shows the cited PDF page with its page count.',
    command: 'read pages',
    step: 3,
  },
  {
    id: 'display#36b',
    what: 'The source viewer marks the cited quote and offers zoom and find within the page.',
    step: 'display',
    reason: 'Rendering and view controls over the page the command returns.',
  },
  {
    id: 'display#37',
    what: 'The source viewer shows the cited spreadsheet cells with headings, alignment and the cited cell marked.',
    command: 'read sheets',
    step: 'public',
  },
  {
    id: 'display#38',
    what: 'The source viewer shows loading, missing and failed states with a message and Retry.',
    command: 'read files',
    step: 'public',
  },
  {
    id: 'display#39',
    what: 'A source shows a cached mark.',
    command: 'docs',
    step: 3,
    gap: 'the cached-source state',
  },
];

export const display: CoverageRow[] = [...firstHalf, ...display2];
