import type { CoverageRow } from './types';

// The second half of the display rows, from search on (split to keep each file short).
export const display2: CoverageRow[] = [
  {
    id: 'display#40',
    what: 'Search shows results grouped as deals, findings, checklist, questions and documents across all my '
      + 'deals, with place, document, page and a count of more.',
    command: 'search',
  },
  {
    id: 'display#41',
    what: 'A conversation shows each exchange: my message, attachments, the answer with sources, its state, '
      + 'time, research steps and offer.',
    command: 'chats',
  },
  {
    id: 'display#42',
    what: 'The past conversations list shows each conversation per deal or across deals, last used, with search.',
    command: 'chats',
  },
  {
    id: 'display#43',
    what: 'An answer in progress shows the live research steps or that it waits for sign-in.',
    command: 'chats',
  },
  {
    id: 'display#44',
    what: 'Read suggestion verdicts and states for an answer.',
    command: 'suggestions',
  },
  {
    id: 'display#45a',
    what: 'Read a conversation’s linked finding.',
    command: 'findings',
  },
  {
    id: 'display#45b',
    what: 'Read a conversation’s linked question.',
    command: 'questions',
  },
  {
    id: 'display#47',
    what: 'The deal brief shows paragraphs with links to findings.',
    command: 'brief',
  },
  {
    id: 'display#48',
    what: 'Audit history shows each entry: kind, actor, time, field, from, to, text and what it undoes.',
    command: 'history',
  },
  {
    id: 'display#49a',
    what: 'The interrupted-operations bar lists each interrupted operation with its command and place.',
    command: 'status',
  },
  {
    id: 'display#49b',
    what: 'An interrupted operation offers Retry.',
    command: 'retry',
  },
  {
    id: 'display#49c',
    what: 'An interrupted operation offers Discard.',
    command: 'discard',
  },
  {
    id: 'display#50',
    what: 'Read what was done, warnings, kept notices and undo offers.',
    command: 'status',
  },
  {
    id: 'display#51',
    what: 'Read the user, network state, sync peers, waiting changes, '
      + 'sign-in state and models.',
    command: 'status',
  },
  {
    id: 'display#52',
    what: 'A deal shows why it is read-only: sign in, or two versions to choose between first.',
    command: 'status',
  },
  {
    id: 'display#53a',
    what: 'Read the account name and the app version.',
    command: 'status',
  },
  {
    id: 'display#53c',
    what: 'List models, and read or set the default.',
    command: 'model',
  },
  {
    id: 'display#53d',
    what: 'Read counts of firm checklist lists and items.',
    command: 'status',
  },
  {
    id: 'display#54',
    what: 'Read firm checklist lists by layer and item count.',
    command: 'status',
  },
  {
    id: 'display#55',
    what: 'Read host boot state, any failure and current capabilities.',
    command: 'status',
  },
  {
    id: 'display#56',
    what: 'Task progress shows Draft All, reassessing, memo and check work in progress.',
    command: 'status',
  },
];
