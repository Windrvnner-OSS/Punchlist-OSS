import type { CoverageRow } from './types';

export const dealRecords2: CoverageRow[] = [
  {
    id: 'dealRecords#57', what: 'See how many open questions are settled', command: 'close settled',
  },
  {
    id: 'dealRecords#58a', what: 'Preview and select which settled questions to close.',
    command: 'close settled',
  },
  {
    id: 'dealRecords#58b', what: 'Read which questions are excluded and why.',
    command: 'close settled',
  },
  {
    id: 'dealRecords#64', what: 'Conflict view: pick a version and Keep', command: 'resolve conflicts',
  },
  {
    id: 'dealRecords#65', what: 'Conflict view: the versions shown and which fields differ', command: 'conflicts',
  },
  {
    id: 'dealRecords#66', what: 'Import questions from a Q&A log.', command: 'import questions',
  },
  {
    id: 'dealRecords#67', what: 'Update the Q&A log.', command: 'log',
  },
  {
    id: 'dealRecords#68', what: 'Set the Q&A log folder.', command: 'log',
  },
  {
    id: 'dealRecords#69', what: 'Export Q&A to a spreadsheet.', command: 'export questions',
  },
  {
    id: 'dealRecords#70a', what: 'List deleted questions.', command: 'deleted',
  },
  {
    id: 'dealRecords#70b', what: 'Restore a deleted question.', command: 'restore questions',
  },
  {
    id: 'dealRecords#71', what: 'Preview and undo the last import.', command: 'undo imports',
  },
  {
    id: 'dealRecords#73', what: 'Preview and select unresolved records to add to Q&A, with their links.',
    command: 'add unresolved',
  },
  {
    id: 'dealRecords#75',
    what: 'Findings list rows with their marks: updated, reviewed, two versions, on the list, closed date',
    command: 'findings',
  },
  {
    id: 'dealRecords#76', what: 'Filter findings by status, workstream and reviewed', command: 'findings',
  },
  {
    id: 'dealRecords#77', what: 'Create a finding.', command: 'add findings',
  },
  {
    id: 'dealRecords#78', what: 'Edit a finding and Save', command: 'edit findings',
  },
  {
    id: 'dealRecords#79', what: 'Toggle Reviewed on a finding', command: 'review findings',
  },
  {
    id: 'dealRecords#80', what: 'Close a finding with a note, or Reopen it', command: 'close findings',
  },
  {
    id: 'dealRecords#81', what: 'Delete a finding after asking', command: 'delete findings',
  },
  {
    id: 'dealRecords#82', what: 'Update a finding from Documents', command: 'refresh findings',
  },
  {
    id: 'dealRecords#83', what: 'Finding history lines: raised by, last event, previous version, closed by',
    command: 'history',
  },
  {
    id: 'dealRecords#84b', what: 'Read a finding\'s sources and citations', command: 'findings',
  },
  {
    id: 'dealRecords#85a', what: 'Import an issues list.', command: 'import issues',
  },
  {
    id: 'dealRecords#85b', what: 'Export findings.', command: 'export findings',
  },
  {
    id: 'dealRecords#85c', what: 'List deleted findings.', command: 'deleted',
  },
  {
    id: 'dealRecords#86', what: 'Finding links: Ask the Counterparty and add to the Asked list',
    command: 'add questions',
  },
  {
    id: 'dealRecords#88a', what: 'Add a question from an answer.', command: 'add questions',
  },
  {
    id: 'dealRecords#88b', what: 'Add a finding from an answer.', command: 'add findings',
  },
  {
    id: 'dealRecords#89',
    what: 'Checklist rows with their marks: result, need, why, sources, docs, turned off, asked, deleted finding',
    command: 'items',
  },
  {
    id: 'dealRecords#90', what: 'Filter checklist items: all, gap, finding, open, satisfied, person, off',
    command: 'items',
  },
  {
    id: 'dealRecords#92a', what: 'Add Them: bring the firm\'s items not on this deal', command: 'add items',
  },
  {
    id: 'dealRecords#92b', what: 'See how many of the firm\'s items are not on this deal', command: 'items',
  },
  {
    id: 'dealRecords#93', what: 'Add unresolved checklist records to Q&A.', command: 'add unresolved',
  },
  {
    id: 'dealRecords#94a', what: 'Turn Off an item', command: 'disable items',
  },
  {
    id: 'dealRecords#94b', what: 'Turn an item back On', command: 'enable items',
  },
  {
    id: 'dealRecords#95', what: 'Restore a deleted finding from a checklist row', command: 'restore findings',
  },
  {
    id: 'dealRecords#96', what: 'Ask the Counterparty about an item or gap', command: 'add questions',
  },
  {
    id: 'dealRecords#98b', what: 'Read an item\'s sources and settling documents', command: 'items',
  },
  {
    id: 'dealRecords#100a', what: 'Search one deal for findings, items, questions and documents', command: 'search',
  },
  {
    id: 'dealRecords#100b', what: 'Search every deal at once', command: 'search',
  },
  {
    id: 'dealRecords#105', what: 'Read a cited page and retry a failed read.', command: 'read pages',
  },
  {
    id: 'dealRecords#107', what: 'List documents and the locations cited in them.', command: 'docs',
  },
  {
    id: 'dealRecords#108', what: 'List and select document drafts by date.',
    command: 'families',
  },
  {
    id: 'dealRecords#109a', what: 'Link documents as drafts of one family', command: 'link docs',
  },
  {
    id: 'dealRecords#109b', what: 'Unlink documents from a family', command: 'unlink docs',
  },
  {
    id: 'dealRecords#109c', what: 'Set the current draft of a family', command: 'set current',
  },
  {
    id: 'dealRecords#111a', what: 'Use the suggested answer as a new or replacement response.', command: 'use answers',
  },
  {
    id: 'dealRecords#111b', what: 'Dismiss a suggested answer.', command: 'dismiss suggestions',
  },
  {
    id: 'dealRecords#112', what: 'Look up key information from the deal documents and undo the saved memory.',
    command: 'look up',
    test: 'tests/cli/dealMemory.test.ts > shows the lookup evidence and can undo both topics from one handle',
  },
];
