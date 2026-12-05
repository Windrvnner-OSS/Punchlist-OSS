import type { CoverageRow } from './types';

// The second half of the display rows, from search on (split to keep each file short).
export const display2: CoverageRow[] = [
  {
    id: 'display#40',
    what: 'Search shows results grouped as deals, findings, checklist, questions and documents across all my '
      + 'deals, with place, document, page and a count of more.',
    command: 'search',
    step: 'public',
  },
  {
    id: 'display#41',
    what: 'A conversation shows each exchange: my message, attachments, the answer with sources, its state, '
      + 'time, research steps and offer.',
    command: 'chats',
    step: 'public',
  },
  {
    id: 'display#42',
    what: 'The past conversations list shows each conversation per deal or across deals, last used, with search.',
    command: 'chats',
    step: 'public',
  },
  {
    id: 'display#43',
    what: 'An answer in progress shows the live research steps or that it waits for sign-in.',
    command: 'chats',
    step: 4,
    gap: 'that an answer waits for sign-in',
  },
  {
    id: 'display#44',
    what: 'Suggested question cards under an answer show their verdict, asking or failed, and put away.',
    command: 'suggestions',
    step: 4,
    gap: 'the live verdict and the suggestions listed by conversation',
  },
  {
    id: 'display#45a',
    what: 'The side pane beside a conversation shows a finding.',
    command: 'findings',
    step: 'public',
  },
  {
    id: 'display#45b',
    what: 'The side pane beside a conversation shows a question.',
    command: 'questions',
    step: 'public',
  },
  {
    id: 'display#46',
    what: 'The queue strip shows the filtered questions or findings, the position in them and their titles.',
    step: 'display',
    reason: 'The position and stepping are view state over a list the commands already return.',
  },
  {
    id: 'display#47',
    what: 'The deal brief shows paragraphs with links to findings.',
    command: 'brief',
    step: 'public',
  },
  {
    id: 'display#48',
    what: 'Audit history shows each entry: kind, actor, time, field, from, to, text and what it undoes.',
    command: 'history',
    step: 'public',
  },
  {
    id: 'display#49a',
    what: 'The interrupted-operations bar lists each interrupted operation with its command and place.',
    command: 'status',
    step: 'public',
  },
  {
    id: 'display#49b',
    what: 'An interrupted operation offers Retry.',
    command: 'retry',
    step: 'public',
  },
  {
    id: 'display#49c',
    what: 'An interrupted operation offers Discard.',
    command: 'discard',
    step: 'public',
  },
  {
    id: 'display#50',
    what: 'Notices and toasts show what was done, warnings, kept notices and undo offers.',
    command: 'status',
    step: 'public',
  },
  {
    id: 'display#51',
    what: 'The account row and connection card show the user, network state, sync peers, waiting changes, '
      + 'sign-in state and models.',
    command: 'status',
    step: 'public',
  },
  {
    id: 'display#52',
    what: 'A deal shows why it is read-only: sign in, or two versions to choose between first.',
    command: 'status',
    step: 'public',
  },
  {
    id: 'display#53a',
    what: 'Settings shows the account name and the app version.',
    command: 'status',
    step: 'public',
  },
  {
    id: 'display#53b',
    what: 'Settings offers appearance and which screen deals open on.',
    step: 'display',
    reason: 'Per-person view preferences of the window, not deal data.',
  },
  {
    id: 'display#53c',
    what: 'Settings shows the models and the default model, and sets the default.',
    command: 'model',
    step: 'public',
  },
  {
    id: 'display#53d',
    what: 'Settings summarizes the checklist as General and a number of lists and items.',
    command: 'status',
    step: 'public',
  },
  {
    id: 'display#54',
    what: 'The firm checklist dialog shows the lists by layer, the items in each and their counts.',
    command: 'status',
    step: 'public',
  },
  {
    id: 'display#55',
    what: 'The window shows the boot state, a failed boot, and what the app can do now.',
    command: 'status',
    step: 'public',
  },
  {
    id: 'display#56',
    what: 'Task progress shows Draft All, reassessing, memo and check work in progress.',
    command: 'status',
    step: 'public',
  },
  {
    id: 'display#57a',
    what: 'The window keeps focus, open menus, scroll position and zoom.',
    step: 'display',
    reason: 'Screen-only state of the window.',
  },
  {
    id: 'display#57b',
    what: 'The window keeps the current filters and selection of a list.',
    step: 'display',
    reason: 'View state of the open list; the commands take the same filters as flags.',
  },
  {
    id: 'display#57c',
    what: 'The window keeps composer text and held edits that are not yet sent.',
    step: 'display',
    reason: 'Unsent typed text stays in the window until the person sends it.',
  },
  {
    id: 'display#57d',
    what: 'The window keeps whether the rail is open, which columns are hidden and whether the Q&A pane is open.',
    step: 'display',
    reason: 'Layout choices of the window.',
  },
];
