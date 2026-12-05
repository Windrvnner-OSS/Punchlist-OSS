import { dealRecords2 } from './dealRecords2';
import type { CoverageRow } from './types';

// What the deal screens offer and show; the second half is in dealRecords2.ts.
export const dealRecords: CoverageRow[] = [
  {
    id: 'dealRecords#1',
    what: 'Unsent typed text (a field, a rename, a finding, a new deal form, the composer) survives a page change',
    step: 'display', reason: 'Unsent text stays in the window.',
  },
  {
    id: 'dealRecords#2',
    what: 'Unsent merged-response text and the per-field app or log side choice in the Resolve dialog', step: 2,
    ruling: 'The Resolve screen is gone; a log change takes the log value and keeps the displaced app value aside.',
  },
  {
    id: 'dealRecords#3', what: 'Merge Both Versions: a model merge of the app and log responses', step: 2,
    ruling: 'The Resolve screen is gone; a log change takes the log value and keeps the displaced app value aside.',
  },
  {
    id: 'dealRecords#4', what: 'Which unresolved points are unchecked and which links were chosen before adding them',
    step: 'display', reason: 'A choice not yet sent stays in the window.',
  },
  {
    id: 'dealRecords#5a', what: 'Preview the unresolved points and their links', command: 'add unresolved',
    step: 'public',
  },
  {
    id: 'dealRecords#5b', what: 'Retry the unresolved points the model could not phrase', command: 'retry unresolved',
    step: 'public',
  },
  {
    id: 'dealRecords#5c', what: 'Add the reviewed unresolved points to the Q&A', command: 'add unresolved',
    step: 'public',
  },
  {
    id: 'dealRecords#6a', what: 'Confirm a Draft All batch of every open question', command: 'draft all',
    step: 'public',
  },
  {
    id: 'dealRecords#6b', what: 'Stop a running Draft All batch', command: 'stop drafting', step: 'public',
  },
  {
    id: 'dealRecords#7a', what: 'Read a record\'s history lines and who closed it', command: 'history', step: 'public',
  },
  {
    id: 'dealRecords#7b', what: 'Read who last edited a question', command: 'history', step: 'public',
  },
  {
    id: 'dealRecords#8a', what: 'List the drafts of a document family', command: 'families', step: 'public',
  },
  {
    id: 'dealRecords#8b', what: 'List every place a document sits', command: 'docs', step: 'public',
  },
  {
    id: 'dealRecords#9a', what: 'Open a cited page and read its text', command: 'read pages', step: 'public',
  },
  {
    id: 'dealRecords#9b', what: 'Retry reading a cited page', command: 'read pages', step: 'public',
  },
  {
    id: 'dealRecords#10', what: 'Loading, refreshing and polling a deal into the window', step: 'display',
    reason: 'Loading is window state; every read loads by itself.',
  },
  {
    id: 'dealRecords#11', what: 'Column choices and the open question per deal kept between visits', step: 'display',
    reason: 'A preference of the window.',
  },
  {
    id: 'dealRecords#12', what: 'Edit the counterparty inline', command: 'edit deals', step: 'public',
  },
  {
    id: 'dealRecords#13a', what: 'Rename the deal', command: 'edit deals', step: 'public',
  },
  {
    id: 'dealRecords#13b', what: 'Unsent rename text and the Keep Mine or Take Theirs choice', step: 'display',
    reason: 'Unsent text stays in the window.',
  },
  {
    id: 'dealRecords#14', what: 'Pick the deal status', command: 'edit deals', step: 'public',
  },
  {
    id: 'dealRecords#15', what: 'Check Again: re-check the whole deal', command: 'check', step: 'public',
  },
  {
    id: 'dealRecords#16', what: 'See when the deal was last checked and whether a check is running',
    command: 'status', step: 'public',
  },
  {
    id: 'dealRecords#17', what: 'Make the deal memo', command: 'memo', step: 'public',
  },
  {
    id: 'dealRecords#18', what: 'Delete the deal after two confirmations', command: 'delete deals', step: 'public',
  },
  {
    id: 'dealRecords#19a', what: 'Open question counts shown on the Q&A tab', command: 'questions', step: 'public',
  },
  {
    id: 'dealRecords#19b', what: 'Open finding counts shown on the Findings tab', command: 'findings', step: 'public',
  },
  {
    id: 'dealRecords#19c', what: 'Breadcrumb trail above the deal', step: 'display',
    reason: 'Navigation stays in the window.',
  },
  {
    id: 'dealRecords#20', what: 'Home and deal tab links', step: 'display', reason: 'Navigation stays in the window.',
  },
  {
    id: 'dealRecords#21', what: 'Resume, Start Indexing or Retry Now on a stalled deal', command: 'index',
    step: 'public',
  },
  {
    id: 'dealRecords#22', what: 'See how far indexing got and why it is waiting', command: 'status', step: 'public',
  },
  {
    id: 'dealRecords#23', what: 'Add folders to a deal with no data room', command: 'add folders', step: 'public',
  },
  {
    id: 'dealRecords#24', what: 'Loading the deal when its page opens', step: 'display',
    reason: 'Loading is window state.',
  },
  {
    id: 'dealRecords#25', what: 'Edit Structure, Sector and Technology as free text', command: 'edit deals',
    step: 'public',
  },
  {
    id: 'dealRecords#26',
    what: 'Pick a firm list for Structure, Sector or Technology, with the ask about items going off',
    command: 'edit deals', step: 'public',
  },
  {
    id: 'dealRecords#27', what: 'See the names of the firm lists offered in the pick', command: 'status',
    step: 'public',
  },
  {
    id: 'dealRecords#28a', what: 'Standing bars: Findings, Checklist and Q&A counts', command: 'items', step: 'public',
  },
  {
    id: 'dealRecords#28b', what: 'Standing marks: findings deleted and records out of date', command: 'deleted',
    step: 'public',
  },
  {
    id: 'dealRecords#29', what: 'Links from the standing bars that set a filter or open a page', step: 'display',
    reason: 'Navigation stays in the window.',
  },
  {
    id: 'dealRecords#30a', what: 'Run the check from the check line, deep or only what was left out',
    command: 'check', step: 'public',
  },
  {
    id: 'dealRecords#30b',
    what: 'See the check line: running, failed, left out, spot check disagreed, unchecked count', command: 'status',
    step: 'public',
  },
  {
    id: 'dealRecords#31', what: 'See the gaps in the documents list', command: 'gaps', step: 'public',
  },
  {
    id: 'dealRecords#32',
    what: 'Documents panel: folder rows, indexed and read bars, copies counted once, Also in another deal',
    command: 'status', step: 'public',
  },
  {
    id: 'dealRecords#33', what: 'See the Not on this PC and Files not found folder notices', command: 'status',
    step: 'public',
  },
  {
    id: 'dealRecords#34', what: 'Locate missing folders and use the found ones', command: 'locate folders', step: 'public',
  },
  {
    id: 'dealRecords#35', what: 'Folders button that opens the Folders dialog', step: 'display',
    reason: 'Opening a dialog stays in the window.',
  },
  {
    id: 'dealRecords#36a', what: 'Edit a folder label', command: 'edit deals', step: 'public',
  },
  {
    id: 'dealRecords#36b', what: 'Remove a folder after asking', command: 'remove folders', step: 'public',
  },
  {
    id: 'dealRecords#36c', what: 'Restore a removed folder', command: 'restore folders', step: 'public',
  },
  {
    id: 'dealRecords#36d', what: 'Add folders and index them', command: 'add folders', step: 'public',
  },
  {
    id: 'dealRecords#37', what: 'Is this the same deal: Join, Create Anyway or Back', command: 'join deals',
    step: 'public',
  },
  {
    id: 'dealRecords#38',
    what: 'Question table rows with their marks: draft, changed in log, two versions, same number',
    command: 'questions', step: 'public',
  },
  {
    id: 'dealRecords#39', what: 'Filter questions by status tab, workstream and words', command: 'questions',
    step: 'public',
  },
  {
    id: 'dealRecords#40', what: 'Row click, arrow keys, Home, End, Page keys, Enter and Escape on the question table',
    step: 'display', reason: 'Focus and selection.',
  },
  {
    id: 'dealRecords#41', what: 'Remember the open question and column choices', step: 'display',
    reason: 'A preference of the window.',
  },
  {
    id: 'dealRecords#42', what: 'Add a question', command: 'add questions', step: 'public',
  },
  {
    id: 'dealRecords#43', what: 'Set a question open, answered or closed', command: 'mark questions', step: 'public',
  },
  {
    id: 'dealRecords#44',
    what: 'Edit workstream, priority, sender, received, question text, responder and response date',
    command: 'edit questions', step: 'public',
  },
  {
    id: 'dealRecords#45', what: 'Edit the response text inline', command: 'answer questions', step: 'public',
  },
  {
    id: 'dealRecords#46', what: 'Changed elsewhere: Keep Mine or Take Theirs on a field', step: 'display',
    reason: 'The stale-edit check is in the command; the choice is window state.',
  },
  {
    id: 'dealRecords#47', what: 'Unsent field text kept for an inline edit', step: 'display',
    reason: 'Unsent text stays in the window.',
  },
  {
    id: 'dealRecords#48', what: 'Make this question number Q<n>', command: 'renumber questions', step: 'public',
  },
  {
    id: 'dealRecords#49', what: 'Delete a question after asking', command: 'delete questions', step: 'public',
  },
  {
    id: 'dealRecords#50', what: 'Previous, Next, Close and the Discuss link on the open question', step: 'display',
    reason: 'Navigation stays in the window.',
  },
  {
    id: 'dealRecords#51', what: 'Draft from Documents, Draft Again and Retry', command: 'draft questions',
    step: 'public',
  },
  {
    id: 'dealRecords#52', what: 'See a question\'s draft: pending, failed, none, found, stale, sources',
    command: 'questions', step: 'public',
  },
  {
    id: 'dealRecords#53', what: 'Use a draft as the response, with the Replace Your Text confirm',
    command: 'use drafts', step: 'public',
  },
  {
    id: 'dealRecords#54', what: 'Discard a draft', command: 'discard drafts', step: 'public',
  },
  {
    id: 'dealRecords#55a', what: 'Draft All Open: arm and confirm', command: 'draft all', step: 'public',
  },
  {
    id: 'dealRecords#55b', what: 'See Drafting N of M progress', command: 'status', step: 'public',
  },
  {
    id: 'dealRecords#55c', what: 'Stop a running Draft All', command: 'stop drafting', step: 'public',
  },
  {
    id: 'dealRecords#56', what: 'Close one settled question', command: 'close settled', step: 'public',
  },
  ...dealRecords2,
  {
    id: 'dealRecords#115', command: 'check answers', step: 'public',
    what: 'Check whether a proposed response addresses a question.',
    evidence: {
      file: 'tests/app/dealActions.test.ts', name: 'says whether an answer addresses a question: yes, partly, no',
      entry: 'CheckAnswer',
    },
  },
  {
    id: 'dealRecords#116', command: 'group items', step: 'public',
    what: 'Set the section and subsection of a deal checklist item.',
    evidence: {
      file: 'tests/app/windowRecordCatalog.test.ts',
      name: 'regroups a checklist item through the desktop hosted session',
      entry: 'RegroupDealItems',
    },
  },
];
