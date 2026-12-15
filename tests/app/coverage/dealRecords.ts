import { dealRecords2 } from './dealRecords2';
import type { CoverageRow } from './types';

export const dealRecords: CoverageRow[] = [
  {
    id: 'dealRecords#5a', what: 'Preview the unresolved points and their links', command: 'add unresolved',
  },
  {
    id: 'dealRecords#5b', what: 'Retry the unresolved points the model could not phrase', command: 'retry unresolved',
  },
  {
    id: 'dealRecords#5c', what: 'Add the reviewed unresolved points to the Q&A', command: 'add unresolved',
  },
  {
    id: 'dealRecords#6a', what: 'Confirm a Draft All batch of every open question', command: 'draft all',
  },
  {
    id: 'dealRecords#6b', what: 'Stop a running Draft All batch', command: 'stop drafting',
  },
  {
    id: 'dealRecords#7a', what: 'Read a record\'s history lines and who closed it', command: 'history',
  },
  {
    id: 'dealRecords#7b', what: 'Read who last edited a question', command: 'history',
  },
  {
    id: 'dealRecords#8a', what: 'List the drafts of a document family', command: 'families',
  },
  {
    id: 'dealRecords#8b', what: 'List every place a document sits', command: 'docs',
  },
  {
    id: 'dealRecords#9a', what: 'Open a cited page and read its text', command: 'read pages',
  },
  {
    id: 'dealRecords#9b', what: 'Retry reading a cited page', command: 'read pages',
  },
  {
    id: 'dealRecords#12', what: 'Edit the counterparty inline', command: 'edit deals',
  },
  {
    id: 'dealRecords#13a', what: 'Rename the deal', command: 'edit deals',
  },
  {
    id: 'dealRecords#14', what: 'Pick the deal status', command: 'edit deals',
  },
  {
    id: 'dealRecords#15', what: 'Check Again: re-check the whole deal', command: 'check',
  },
  {
    id: 'dealRecords#16', what: 'See when the deal was last checked and whether a check is running',
    command: 'status',
  },
  {
    id: 'dealRecords#17', what: 'Make the deal memo', command: 'memo',
  },
  {
    id: 'dealRecords#18', what: 'Delete the deal after two confirmations', command: 'delete deals',
  },
  {
    id: 'dealRecords#19a', what: 'Count open questions.', command: 'questions',
  },
  {
    id: 'dealRecords#19b', what: 'Count open findings.', command: 'findings',
  },
  {
    id: 'dealRecords#21', what: 'Resume, Start Indexing or Retry Now on a stalled deal', command: 'index',
  },
  {
    id: 'dealRecords#22', what: 'See how far indexing got and why it is waiting', command: 'status',
  },
  {
    id: 'dealRecords#23', what: 'Add folders to a deal with no data room', command: 'add folders',
  },
  {
    id: 'dealRecords#25', what: 'Edit Structure, Sector and Technology as free text', command: 'edit deals',
  },
  {
    id: 'dealRecords#26',
    what: 'Pick a firm list for Structure, Sector or Technology, with the ask about items going off',
    command: 'edit deals',
  },
  {
    id: 'dealRecords#27', what: 'See the names of the firm lists offered in the pick', command: 'status',
  },
  {
    id: 'dealRecords#28a', what: 'Standing bars: Findings, Checklist and Q&A counts', command: 'items',
  },
  {
    id: 'dealRecords#28b', what: 'Standing marks: findings deleted and records out of date', command: 'deleted',
  },
  {
    id: 'dealRecords#30a', what: 'Run the check from the check line, deep or only what was left out',
    command: 'check',
  },
  {
    id: 'dealRecords#30b',
    what: 'See the check line: running, failed, left out, spot check disagreed, unchecked count', command: 'status',
  },
  {
    id: 'dealRecords#31', what: 'See the gaps in the documents list', command: 'gaps',
  },
  {
    id: 'dealRecords#32',
    what: 'List folder indexing and read counts, counting copies once, and folders in other deals',
    command: 'status',
  },
  {
    id: 'dealRecords#33', what: 'See the Not on this PC and Files not found folder notices', command: 'status',
  },
  {
    id: 'dealRecords#34', what: 'Locate missing folders and use the found ones', command: 'locate folders',
  },
  {
    id: 'dealRecords#36a', what: 'Edit a folder label', command: 'edit deals',
  },
  {
    id: 'dealRecords#36b', what: 'Remove a folder after asking', command: 'remove folders',
  },
  {
    id: 'dealRecords#36c', what: 'Restore a removed folder', command: 'restore folders',
  },
  {
    id: 'dealRecords#36d', what: 'Add folders and index them', command: 'add folders',
  },
  {
    id: 'dealRecords#37', what: 'Is this the same deal: Join, Create Anyway or Back', command: 'join deals',
  },
  {
    id: 'dealRecords#38',
    what: 'Question table rows with their marks: draft, changed in log, two versions, same number',
    command: 'questions',
  },
  {
    id: 'dealRecords#39', what: 'Filter questions by status, workstream and words.', command: 'questions',
  },
  {
    id: 'dealRecords#42', what: 'Add a question', command: 'add questions',
  },
  {
    id: 'dealRecords#43', what: 'Set a question open, answered or closed', command: 'mark questions',
  },
  {
    id: 'dealRecords#44',
    what: 'Edit workstream, priority, sender, received, question text, responder and response date',
    command: 'edit questions',
  },
  {
    id: 'dealRecords#45', what: 'Edit the response text inline', command: 'answer questions',
  },
  {
    id: 'dealRecords#48', what: 'Make this question number Q<n>', command: 'renumber questions',
  },
  {
    id: 'dealRecords#49', what: 'Delete a question after asking', command: 'delete questions',
  },
  {
    id: 'dealRecords#51', what: 'Draft from Documents, Draft Again and Retry', command: 'draft questions',
  },
  {
    id: 'dealRecords#52', what: 'See a question\'s draft: pending, failed, none, found, stale, sources',
    command: 'questions',
  },
  {
    id: 'dealRecords#53', what: 'Use a draft as the response, with the Replace Your Text confirm',
    command: 'use drafts',
  },
  {
    id: 'dealRecords#54', what: 'Discard a draft', command: 'discard drafts',
  },
  {
    id: 'dealRecords#55a', what: 'Draft All Open: arm and confirm', command: 'draft all',
  },
  {
    id: 'dealRecords#55b', what: 'See Drafting N of M progress', command: 'status',
  },
  {
    id: 'dealRecords#55c', what: 'Stop a running Draft All', command: 'stop drafting',
  },
  {
    id: 'dealRecords#56', what: 'Close one settled question', command: 'close settled',
  },
  ...dealRecords2,
  {
    id: 'dealRecords#115', command: 'check answers',
    what: 'Check whether a proposed response addresses a question.',
    test: 'tests/app/dealActions.test.ts > says whether an answer addresses a question: yes, partly, no',
  },
  {
    id: 'dealRecords#117', command: 'check new',
    what: 'Follow new and changed documents through to settled items and findings without checking everything again.',
    test: 'tests/app/checkNewDocuments.test.ts > hands back what the first pass wrote, found open and could not settle',
  },
  {
    id: 'dealRecords#116', command: 'group items',
    what: 'Set the section and subsection of a deal checklist item.',
    test: 'tests/app/hostedRecordCatalog.test.ts > regroups a checklist item through the hosted session',
  },
];
