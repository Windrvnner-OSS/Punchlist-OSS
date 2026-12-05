import type { CoverageRow } from './types';

// Files, imports, logs and exports; a split row keeps its number with a letter.
export const files: CoverageRow[] = [
  {
    id: 'files#1', command: 'deals', step: 'public',
    what: 'The Add Deal list shows every deal in the shared folder, with search and an "In your deals" mark.',
  },
  {
    id: 'files#2', command: 'join deals', step: 'public',
    what: 'Add a shared deal to the person\'s own deals.',
  },
  {
    id: 'files#3', step: 'display',
    what: 'The New Deal button opens the new-deal dialog.',
    reason: 'It only opens a dialog; the command that creates a deal is listed in the rows below.',
  },
  {
    id: 'files#4', command: 'join deals', step: 'public',
    what: 'Remove a deal from the person\'s own deals, after a confirmation with Keep It and Remove.',
  },
  {
    id: 'files#5a', step: 'display',
    what: 'Typed Name and Counterparty text in the new-deal form, kept as an unsent draft.',
    reason: 'Unsent typed text stays in the window.',
  },
  {
    id: 'files#5b', command: 'status', step: 'public',
    what: 'The Structure, Sector and Technology pickers offer the choices from the firm\'s checklist lists.',
  },
  {
    id: 'files#6', command: 'add deals', step: 'public',
    what: 'Create a deal without folders, asking first when a likely twin deal exists, with Create Anyway.',
  },
  {
    id: 'files#7', command: 'add deals', step: 'public',
    what: 'Create a deal together with its folders and start indexing them.',
  },
  {
    id: 'files#8', command: 'add folders', step: 'public',
    what: 'Choose, paste or drop folders and see their scan: file count, size, overlap and already-listed checks.',
  },
  {
    id: 'files#9', step: 'display',
    what: 'The To Add rows let a person rename a folder label or drop a folder before it is saved.',
    reason: 'These edit the unsaved form; nothing is stored until the folders are added.',
  },
  {
    id: 'files#10a', command: 'deals', step: 'public',
    what: 'The Folders dialog lists the deal\'s folders and its removed folders.',
  },
  {
    id: 'files#10b', command: 'status', step: 'public',
    what: 'Each folder shows its file count and how many of them are indexed ("n of m indexed").',
  },
  {
    id: 'files#11', command: 'edit deals', step: 'public',
    what: 'Edit a folder\'s label in place.',
  },
  {
    id: 'files#12', command: 'remove folders', step: 'public',
    what: 'Remove a folder from the deal, after the confirmation "Remove this folder from the deal?".',
  },
  {
    id: 'files#13', command: 'restore folders', step: 'public',
    what: 'Restore a removed folder from the Removed list.',
  },
  {
    id: 'files#14', command: 'add folders', step: 'public',
    what: 'Add and Index: add chosen folders to an existing deal and start indexing them.',
  },
  {
    id: 'files#15a', command: 'folders', step: 'public',
    what: 'List the deal folders missing from this PC with the reason, and a notice of how many are missing.',
  },
  {
    id: 'files#15b', command: 'locate folders', step: 'public',
    what: 'Locate or change a missing top folder, see the folders found under it, and use them to relink the deal.',
  },
  {
    id: 'files#16', command: 'delete deals', step: 'public',
    what: 'Delete a deal: type its name, confirm a second time, with no Undo.',
  },
  {
    id: 'files#17', command: 'status', step: 'public',
    what: 'The firm checklist shelf: lists by layer with item counts, who and when, and "in two versions".',
  },
  {
    id: 'files#18', step: 'display',
    what: 'Import a List, Replace and Back buttons move between the shelf and the import steps.',
    reason: 'They only navigate the import dialog; the import itself is in the rows below.',
  },
  {
    id: 'files#19', command: 'import items', step: 'public',
    what: 'Pick, drop or paste a checklist file, with a line showing any error reading it.',
  },
  {
    id: 'files#20', command: 'import items', step: 'public',
    what: 'The model reads the list: shown items, left-out lines to include, Retry, columns, sheet and heading row.',
  },
  {
    id: 'files#21', command: 'import items', step: 'public',
    what: 'Review the import: duplicate pairs, wording suggestions, ask toggles, checks, destination name and layer.',
  },
  {
    id: 'files#22', command: 'import items', step: 'public',
    what: 'Import: apply the reviewed list to the firm list and to every deal.',
  },
  {
    id: 'files#23', command: 'undo imports', step: 'public',
    what: 'Undo All on the result of a checklist import.',
  },
  {
    id: 'files#24', command: 'resolve conflicts', step: 'public',
    what: 'Choose between the two versions of a firm checklist list.',
  },
  {
    id: 'files#25', step: 'display',
    what: 'An import in progress is kept on this PC so the person can reopen it where they left it.',
    reason: 'A draft of unfinished input stays in the window.',
  },
  {
    id: 'files#26', command: 'import questions', step: 'public',
    what: 'Pick or drop a spreadsheet and see the file name, row count, sheet list and "layout proposed by AI".',
  },
  {
    id: 'files#27', command: 'import questions', step: 'public',
    what: 'Choose the sheet, heading row and columns, and ask the model to find the table.',
  },
  {
    id: 'files#28', command: 'import questions', step: 'public',
    what: 'Preview the import: first rows, what will be overwritten, could-match suggestions and the footer counts.',
  },
  {
    id: 'files#29', command: 'import questions', step: 'public',
    what: 'Mark questions that have a response as Answered, and accept a suggested match.',
  },
  {
    id: 'files#30', command: 'import questions', step: 'public',
    what: 'Import: write the questions from the spreadsheet, after a confirmation.',
  },
  {
    id: 'files#31', command: 'log', step: 'public',
    what: 'Make the imported file the deal\'s Q&A log, and show whether the file is already the log.',
  },
  {
    id: 'files#32a', step: 'display',
    what: 'Change or start over clears the kept import form.',
    reason: 'It clears an unsent form held by the window.',
  },
  {
    id: 'files#32b', command: 'retry', step: 'public',
    what: 'Recover an interrupted import: retry it or discard it.',
  },
  {
    id: 'files#33', command: 'log', step: 'public',
    what: 'Update Q&A Log: bring the log file and the questions in step with each other.',
  },
  {
    id: 'files#34', command: 'log', step: 'public',
    what: 'The result shows counts changed, added, answered and updated, and what was filed in the archive.',
  },
  {
    id: 'files#35', command: 'log', step: 'public',
    what: 'Retry a busy log update, and resolve or show the notice it left.',
  },
  {
    id: 'files#36', command: 'place edits', step: 'public',
    what: 'Where does this edit go: see the question, the edit and the candidate rows, place it or leave it out.',
  },
  {
    id: 'files#37a', command: 'log', step: 'public',
    what: 'Change the folder where the Q&A log is kept.',
  },
  {
    id: 'files#37b', command: 'deals', step: 'public',
    what: 'The log path is shown on hover over the Log folder button.',
  },
  {
    id: 'files#38', command: 'export questions', step: 'public',
    what: 'Export the Q&A log to Excel by status, submitted by and workstream, with a note for cut cells.',
  },
  {
    id: 'files#39', command: 'questions', step: 'public',
    what: 'The export dialog shows per-firm counts, workstream choices and the total for the chosen filters.',
  },
  {
    id: 'files#40', command: 'export findings', step: 'public',
    what: 'Export findings to Excel by status and workstream, with a Reviewed only choice.',
  },
  {
    id: 'files#41', command: 'memo', step: 'public',
    what: 'Make the deal memo, showing "Making the deal memo" progress and a Retry notice.',
  },
  {
    id: 'files#42', command: 'import issues', step: 'public',
    what: 'Pick, drop or paste an issues list, with a line showing any error reading it.',
  },
  {
    id: 'files#43', command: 'import issues', step: 'public',
    what: 'Review the issues list: Already Raised points, New Findings with title and workstream, and the counts.',
  },
  {
    id: 'files#44', command: 'import issues', step: 'public',
    what: 'Keep a point separate with a checkbox on each point.',
  },
  {
    id: 'files#45', command: 'import issues', step: 'public',
    what: 'Import the issues list from a file and create its findings.',
  },
  {
    id: 'files#46', command: 'findings', step: 'public',
    what: 'A finding shows an "n on issues list" mark with a tooltip.',
  },
  {
    id: 'files#47', command: 'remove issues', step: 'public',
    what: 'Remove an issues list from the Deleted dialog, after a confirmation.',
  },
  {
    id: 'files#48', step: 'display',
    what: 'Start over, change and swap confirmations, and the kept pasted text of an issues list.',
    reason: 'These are unsent input and choices held by the window.',
  },
  {
    id: 'files#49', step: 'display',
    what: 'The dialog shell, drop-zone hover, busy marks and the pending-save display.',
    reason: 'Hover, busy marks and dialog chrome are window-only state.',
  },
  {
    id: 'files#50', command: 'add lists', step: 'public',
    what: 'Bring a list into the firm checklist or replace the matching list.',
    evidence: {
      file: 'tests/app/checklistNameRule.test.ts', name: 'writes a capitalization-only re-import to the same list',
      entry: 'BringInList',
    },
  },
  {
    id: 'files#51', command: 'add docs', step: 'public',
    what: 'Attach a selected file to the deal without adding it to the conversation composer.',
    evidence: {
      file: 'tests/host/catalogFiles.test.ts', name: 'attachment uses the selected PDF without modifying the composer',
      entry: 'AttachSelectedFile',
    },
  },
  {
    id: 'files#52', command: 'scan docs', step: 'public',
    what: 'Look for new documents and update the recorded counts for the indexed folders.',
    evidence: {
      file: 'tests/app/lookForNewDocumentsAction.test.ts',
      name: 'follows the run it starts, records its counts and gives finished',
      entry: 'LookForNewDocuments',
    },
  },
];
