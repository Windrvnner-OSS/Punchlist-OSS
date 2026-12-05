import type { CoverageRow } from './types';

// The second half of the deal screens rows (see dealRecords.ts).
export const dealRecords2: CoverageRow[] = [
  {
    id: 'dealRecords#57', what: 'See how many open questions are settled', command: 'close settled', step: 'public',
  },
  {
    id: 'dealRecords#58a', what: 'Close Settled dialog: the to-close list, checkboxes and Close N',
    command: 'close settled', step: 'public',
  },
  {
    id: 'dealRecords#58b', what: 'Close Settled dialog: the Left Out rows with their reasons',
    command: 'close settled', step: 5, gap: 'the left-out rows with reasons in the preview',
  },
  {
    id: 'dealRecords#59', what: 'Resolve button that opens the Resolve dialog', step: 2,
    ruling: 'The Resolve screen is gone; a log change takes the log value and keeps the displaced app value aside.',
  },
  {
    id: 'dealRecords#60', what: 'Resolve: pick the app or log version, per field, then Keep Selected', step: 2,
    ruling: 'The Resolve screen is gone; a log change takes the log value and keeps the displaced app value aside.',
  },
  {
    id: 'dealRecords#61', what: 'Resolve: Merge Both Versions, merge again, edit the merged text', step: 2,
    ruling: 'The Resolve screen is gone; a log change takes the log value and keeps the displaced app value aside.',
  },
  {
    id: 'dealRecords#62', what: 'Resolve: who last edited the app side', step: 2,
    ruling: 'The Resolve screen is gone; a log change takes the log value and keeps the displaced app value aside.',
  },
  {
    id: 'dealRecords#63', what: 'Resolve: the log and app versions shown side by side', step: 2,
    ruling: 'The Resolve screen is gone; a log change takes the log value and keeps the displaced app value aside.',
  },
  {
    id: 'dealRecords#64', what: 'Conflict view: pick a version and Keep', command: 'resolve conflicts',
    step: 'public',
  },
  {
    id: 'dealRecords#65', what: 'Conflict view: the versions shown and which fields differ', command: 'conflicts',
    step: 3,
  },
  {
    id: 'dealRecords#66', what: 'Menu: Import Q&A Log', command: 'import questions', step: 'public',
  },
  {
    id: 'dealRecords#67', what: 'Menu: Update Q&A Log', command: 'log', step: 'public',
  },
  {
    id: 'dealRecords#68', what: 'Menu: choose the Log folder', command: 'log', step: 'public',
  },
  {
    id: 'dealRecords#69', what: 'Menu: Export Q&A Log', command: 'export questions', step: 'public',
  },
  {
    id: 'dealRecords#70a', what: 'Menu: Deleted, the list of deleted questions', command: 'deleted', step: 3,
  },
  {
    id: 'dealRecords#70b', what: 'Menu: Deleted, Restore a question', command: 'restore questions', step: 'public',
  },
  {
    id: 'dealRecords#71', what: 'Menu: Undo Last Import with its plan text', command: 'undo imports', step: 'public',
  },
  {
    id: 'dealRecords#72', what: 'Menu: Show in the List column checkboxes', step: 'display',
    reason: 'A preference of the window.',
  },
  {
    id: 'dealRecords#73', what: 'Add All Unresolved dialog: preview rows, uncheck, links, Retry, Add N',
    command: 'add unresolved', step: 5, gap: 'retry of the unphrased points (retry unresolved)',
  },
  {
    id: 'dealRecords#74', what: 'Discuss link and scopes of the open question', step: 'display',
    reason: 'Navigation stays in the window.',
  },
  {
    id: 'dealRecords#75',
    what: 'Findings list rows with their marks: updated, reviewed, two versions, on the list, closed date',
    command: 'findings', step: 3, gap: 'the row marks and the screen\'s order',
  },
  {
    id: 'dealRecords#76', what: 'Filter findings by status, workstream and reviewed', command: 'findings', step: 3,
    gap: 'the status, workstream and reviewed filters',
  },
  {
    id: 'dealRecords#77', what: 'New Finding card and Create Finding', command: 'add findings', step: 'public',
  },
  {
    id: 'dealRecords#78', what: 'Edit a finding and Save', command: 'edit findings', step: 'public',
  },
  {
    id: 'dealRecords#79', what: 'Toggle Reviewed on a finding', command: 'review findings', step: 'public',
  },
  {
    id: 'dealRecords#80', what: 'Close a finding with a note, or Reopen it', command: 'close findings',
    step: 'public',
  },
  {
    id: 'dealRecords#81', what: 'Delete a finding after asking', command: 'delete findings', step: 'public',
  },
  {
    id: 'dealRecords#82', what: 'Update a finding from Documents', command: 'refresh findings', step: 'public',
  },
  {
    id: 'dealRecords#83', what: 'Finding history lines: raised by, last event, previous version, closed by',
    command: 'history', step: 3,
  },
  {
    id: 'dealRecords#84a', what: 'Open a source chip or citation in the side pane', step: 'display',
    reason: 'Opening a pane stays in the window.',
  },
  {
    id: 'dealRecords#84b', what: 'Read a finding\'s sources and citations', command: 'findings', step: 'public',
  },
  {
    id: 'dealRecords#85a', what: 'Menu: Import an issues list', command: 'import issues', step: 'public',
  },
  {
    id: 'dealRecords#85b', what: 'Menu: Export findings', command: 'export findings', step: 'public',
  },
  {
    id: 'dealRecords#85c', what: 'Menu: Deleted, the list of deleted findings', command: 'deleted', step: 3,
  },
  {
    id: 'dealRecords#86', what: 'Finding links: Ask the Counterparty and add to the Asked list',
    command: 'add questions', step: 'public',
  },
  {
    id: 'dealRecords#87', what: 'Unsent ask text on a finding', step: 'display',
    reason: 'Unsent text stays in the window.',
  },
  {
    id: 'dealRecords#88a', what: 'Add a question from an answer card', command: 'add questions', step: 'public',
  },
  {
    id: 'dealRecords#88b', what: 'Add a finding from an answer card', command: 'add findings', step: 'public',
  },
  {
    id: 'dealRecords#89',
    what: 'Checklist rows with their marks: result, need, why, sources, docs, turned off, asked, deleted finding',
    command: 'items', step: 3, gap: 'the deleted-finding and two-versions marks and the screen\'s order',
  },
  {
    id: 'dealRecords#90', what: 'Filter checklist items: all, gap, finding, open, satisfied, person, off',
    command: 'items', step: 3, gap: 'the standing filters',
  },
  {
    id: 'dealRecords#91', what: 'Refresh or retry loading the checklist', step: 'display',
    reason: 'Loading is window state.',
  },
  {
    id: 'dealRecords#92a', what: 'Add Them: bring the firm\'s items not on this deal', command: 'add items',
    step: 'public',
  },
  {
    id: 'dealRecords#92b', what: 'See how many of the firm\'s items are not on this deal', command: 'items', step: 3,
    gap: 'the offered items (items --offered)',
  },
  {
    id: 'dealRecords#93', what: 'Add All Unresolved to Q&A from the checklist menu', command: 'add unresolved',
    step: 5, gap: 'retry of the unphrased points (retry unresolved)',
  },
  {
    id: 'dealRecords#94a', what: 'Turn Off an item', command: 'disable items', step: 'public',
  },
  {
    id: 'dealRecords#94b', what: 'Turn an item back On', command: 'enable items', step: 'public',
  },
  {
    id: 'dealRecords#95', what: 'Restore a deleted finding from a checklist row', command: 'restore findings',
    step: 'public',
  },
  {
    id: 'dealRecords#96', what: 'Ask the Counterparty about an item or gap', command: 'add questions', step: 'public',
  },
  {
    id: 'dealRecords#97', what: 'Open a finding from its link on a checklist row', step: 'display',
    reason: 'Navigation stays in the window.',
  },
  {
    id: 'dealRecords#98a', what: 'Open a source such as Settled on a document', step: 'display',
    reason: 'Opening a pane stays in the window.',
  },
  {
    id: 'dealRecords#98b', what: 'Read an item\'s sources and settling documents', command: 'items', step: 'public',
  },
  {
    id: 'dealRecords#99', what: 'Open an item, close it, Escape', step: 'display', reason: 'Focus and selection.',
  },
  {
    id: 'dealRecords#100a', what: 'Search one deal for findings, items, questions and documents', command: 'search',
    step: 'public',
  },
  {
    id: 'dealRecords#100b', what: 'Search every deal at once', command: 'search', step: 3,
    gap: 'the all-deals option (--all)',
  },
  {
    id: 'dealRecords#101', what: 'Open a search hit and focus it', step: 'display',
    reason: 'Navigation stays in the window.',
  },
  {
    id: 'dealRecords#102', what: 'Search shortcut, rail Search icon and Settings icon', step: 'display',
    reason: 'Navigation stays in the window.',
  },
  {
    id: 'dealRecords#103', what: 'Queue strip for stepping through a list, with its own search box', step: 'display',
    reason: 'Navigation stays in the window.',
  },
  {
    id: 'dealRecords#104', what: 'Filter and More menus and the number formatting', step: 'display',
    reason: 'Menus and formatting stay in the window.',
  },
  {
    id: 'dealRecords#105', what: 'Open a cited page in the document panel, and retry', command: 'read pages', step: 3,
  },
  {
    id: 'dealRecords#106', what: 'Previous and next citation, close, zoom, page turn, Find in document, page keys',
    step: 'display', reason: 'Viewing state stays in the window.',
  },
  {
    id: 'dealRecords#107', what: 'Document name menu and the page menu of a document\'s places', command: 'docs',
    step: 3, gap: 'every place of a document',
  },
  {
    id: 'dealRecords#108', what: 'Drafts of a document: the date button, the list and picking a draft',
    command: 'families', step: 3, gap: 'each draft\'s date',
  },
  {
    id: 'dealRecords#109a', what: 'Link documents as drafts of one family', command: 'link docs', step: 'public',
  },
  {
    id: 'dealRecords#109b', what: 'Unlink documents from a family', command: 'unlink docs', step: 'public',
  },
  {
    id: 'dealRecords#109c', what: 'Set the current draft of a family', command: 'set current', step: 'public',
  },
  {
    id: 'dealRecords#110', what: 'Document names and citation popovers', step: 'display',
    reason: 'Pure display of a name.',
  },
  {
    id: 'dealRecords#111a', what: 'Side pane: Use as Response and Replace', command: 'use answers', step: 'public',
  },
  {
    id: 'dealRecords#111b', what: 'Side pane: Not This One', command: 'dismiss suggestions', step: 'public',
  },
  {
    id: 'dealRecords#112', what: 'Heading-row number field of the Q&A import form', step: 'display',
    reason: 'Unsent text stays in the window.',
  },
  {
    id: 'dealRecords#113', what: 'Local text editor for a finding\'s detail', step: 'display',
    reason: 'Unsent text stays in the window.',
  },
  {
    id: 'dealRecords#114', what: 'Document name, citation popover, filter menu and number-format helpers',
    step: 'display', reason: 'Pure display.',
  },
];
