import type { CoverageRow } from './types';

// Files, imports, logs and exports; a split row keeps its number with a letter.
export const files: CoverageRow[] = [
  {
    id: 'files#1', command: 'deals',
    what: 'The Add Deal list shows every deal in the shared folder, with search and an "In your deals" mark.',
  },
  {
    id: 'files#2', command: 'join deals',
    what: 'Add a shared deal to the person\'s own deals.',
  },
  {
    id: 'files#4', command: 'join deals',
    what: 'Remove a deal from the person\'s own deals, after a confirmation with Keep It and Remove.',
  },
  {
    id: 'files#5b', command: 'status',
    what: 'Read structure, sector and technology choices from the firm\'s checklist lists.',
  },
  {
    id: 'files#6', command: 'add deals',
    what: 'Create a deal without folders, asking first when a likely twin deal exists, with Create Anyway.',
  },
  {
    id: 'files#7', command: 'add deals',
    what: 'Create a deal together with its folders and start indexing them.',
  },
  {
    id: 'files#8', command: 'add folders',
    what: 'Choose, paste or drop folders and see their scan: file count, size, overlap and already-listed checks.',
  },
  {
    id: 'files#10a', command: 'deals',
    what: 'List the deal\'s folders and its removed folders.',
  },
  {
    id: 'files#10b', command: 'status',
    what: 'Each folder shows its file count and how many of them are indexed ("n of m indexed").',
  },
  {
    id: 'files#11', command: 'edit deals',
    what: 'Edit a folder\'s label in place.',
  },
  {
    id: 'files#12', command: 'remove folders',
    what: 'Remove a folder from the deal, after the confirmation "Remove this folder from the deal?".',
  },
  {
    id: 'files#13', command: 'restore folders',
    what: 'Restore a removed folder from the Removed list.',
  },
  {
    id: 'files#14', command: 'add folders',
    what: 'Add and Index: add chosen folders to an existing deal and start indexing them.',
  },
  {
    id: 'files#15a', command: 'folders',
    what: 'List the deal folders missing from this PC with the reason, and a notice of how many are missing.',
  },
  {
    id: 'files#15b', command: 'locate folders',
    what: 'Locate or change a missing top folder, see the folders found under it, and use them to relink the deal.',
  },
  {
    id: 'files#16', command: 'delete deals',
    what: 'Delete a deal: type its name, confirm a second time, with no Undo.',
  },
  {
    id: 'files#17', command: 'status',
    what: 'The firm checklist shelf: lists by layer with item counts, who and when, and "in two versions".',
  },
  {
    id: 'files#19', command: 'import items',
    what: 'Read a supplied checklist file, including the exact Excel template, and report any read error.',
  },
  {
    id: 'files#20', command: 'import items',
    what: 'The model reads the list: shown items, left-out lines to include, Retry, columns, sheet and heading row.',
  },
  {
    id: 'files#21', command: 'import items',
    what: 'Review the import: duplicate pairs, wording suggestions, ask toggles, checks, destination name and layer.',
  },
  {
    id: 'files#22', command: 'import items',
    what: 'Import: apply the reviewed list to the firm list and to every deal.',
  },
  {
    id: 'files#23', command: 'undo imports',
    what: 'Undo All on the result of a checklist import.',
  },
  {
    id: 'files#24', command: 'resolve conflicts',
    what: 'Choose between the two versions of a firm checklist list.',
  },
  {
    id: 'files#26', command: 'import questions',
    what: 'Read the supplied spreadsheet name, row count, sheet list and proposed layout.',
  },
  {
    id: 'files#27', command: 'import questions',
    what: 'Choose the sheet, heading row and columns, and ask the model to find the table.',
  },
  {
    id: 'files#28', command: 'import questions',
    what: 'Preview import rows, replacements, suggested matches and counts.',
  },
  {
    id: 'files#29', command: 'import questions',
    what: 'Mark questions that have a response as Answered, and accept a suggested match.',
  },
  {
    id: 'files#30', command: 'import questions',
    what: 'Import: write the questions from the spreadsheet, after a confirmation.',
  },
  {
    id: 'files#31', command: 'log',
    what: 'Make the imported file the deal\'s Q&A log, and show whether the file is already the log.',
  },
  {
    id: 'files#32b', command: 'retry',
    what: 'Recover an interrupted import: retry it or discard it.',
  },
  {
    id: 'files#33', command: 'log',
    what: 'Update Q&A Log: bring the log file and the questions in step with each other.',
  },
  {
    id: 'files#34', command: 'log',
    what: 'The result shows counts changed, added, answered and updated, and what was filed in the archive.',
  },
  {
    id: 'files#35', command: 'log',
    what: 'Retry a busy log update, and resolve or show the notice it left.',
  },
  {
    id: 'files#36', command: 'place edits',
    what: 'Where does this edit go: see the question, the edit and the candidate rows, place it or leave it out.',
  },
  {
    id: 'files#37a', command: 'log',
    what: 'Change the folder where the Q&A log is kept.',
  },
  {
    id: 'files#37b', command: 'deals',
    what: 'Read the path of the Q&A log.',
  },
  {
    id: 'files#38', command: 'export questions',
    what: 'Export the Q&A log to Excel by status, submitted by and workstream, with a note for cut cells.',
  },
  {
    id: 'files#39', command: 'questions',
    what: 'Read per-firm counts, workstream choices and the total for the chosen filters.',
  },
  {
    id: 'files#40', command: 'export findings',
    what: 'Export findings to Excel by status and workstream, with a Reviewed only choice.',
  },
  {
    id: 'files#41', command: 'memo',
    what: 'Make the deal memo, showing "Making the deal memo" progress and a Retry notice.',
  },
  {
    id: 'files#42', command: 'import issues',
    what: 'Read a supplied issues list and report any read error.',
  },
  {
    id: 'files#43', command: 'import issues',
    what: 'Review the issues list: Already Raised points, New Findings with title and workstream, and the counts.',
  },
  {
    id: 'files#44', command: 'import issues',
    what: 'Choose which issue points stay separate.',
  },
  {
    id: 'files#45', command: 'import issues',
    what: 'Import the issues list from a file and create its findings.',
  },
  {
    id: 'files#46', command: 'findings',
    what: 'A finding shows an "n on issues list" mark with a tooltip.',
  },
  {
    id: 'files#47', command: 'remove issues',
    what: 'Remove an issues list, after a confirmation.',
  },
  {
    id: 'files#50', command: 'export items',
    what: 'Export a master checklist list to an importable Excel template with room for new items.',
  },
  {
    id: 'files#51', command: 'add lists',
    what: 'Bring a list into the firm checklist or replace the matching list.',
    test: 'tests/app/checklistNameRule.test.ts > writes a capitalization-only re-import to the same list',
  },
  {
    id: 'files#52', command: 'add docs',
    what: 'Attach a staged file to the deal.',
    test: 'tests/host/catalogFiles.test.ts > attachment uses the selected PDF and settles the grant once',
  },
  {
    id: 'files#53', command: 'scan docs',
    what: 'Look for new documents and update the recorded counts for the indexed folders.',
    test:
      'tests/app/lookForNewDocumentsAction.test.ts > follows the run it starts, records its counts and gives finished',
  },
];
