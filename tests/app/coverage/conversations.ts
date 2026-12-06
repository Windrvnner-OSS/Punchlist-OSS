import type { CoverageRow } from './types';

export const conversations: CoverageRow[] = [
  {
    id: 'conversations#2',
    what: 'Send puts the typed message into a saved conversation and gets the reply.',
    command: 'ask',
  },
  {
    id: 'conversations#3',
    what: "Start a conversation for a deal, question or finding.",
    command: 'ask',
  },
  {
    id: 'conversations#4',
    what: 'Attach files to a message by clip or drag and drop.',
    command: 'ask',
  },
  {
    id: 'conversations#6',
    what: 'The model pill chooses the model used for answers and saves the choice.',
    command: 'model',
  },
  {
    id: 'conversations#8a',
    what: 'Log the sent text as a new question.',
    command: 'add questions',
  },
  {
    id: 'conversations#9a',
    what: 'The slash command Add unresolved starts adding unresolved points as questions.',
    command: 'add unresolved',
  },
  {
    id: 'conversations#9b',
    what: 'The slash command New deal starts creating a deal.',
    command: 'add deals',
  },
  {
    id: 'conversations#10a',
    what: 'Past Conversations lists saved conversations with their scope.',
    command: 'chats',
  },
  {
    id: 'conversations#10b',
    what: 'Past Conversations searches the saved conversations by words.',
    command: 'chats',
  },
  {
    id: 'conversations#10c',
    what: 'Past Conversations switches between This Deal and All Deals.',
    command: 'chats',
  },
  {
    id: 'conversations#11',
    what: 'Open a saved conversation and continue it with a new message.',
    command: 'ask',
  },
  {
    id: 'conversations#12',
    what: 'A conversation shows the messages of the person and the assistant, their sources and attached files.',
    command: 'chats',
  },
  {
    id: 'conversations#13a',
    what: 'An answer shows its text and citations.',
    command: 'chats',
  },
  {
    id: 'conversations#14a',
    what: 'While an answer is pending the conversation shows the research steps.',
    command: 'chats',
  },
  {
    id: 'conversations#15',
    what: 'Stop ends an answer that is being researched.',
    command: 'ask',
  },
  {
    id: 'conversations#16',
    what: 'Retry asks again after an answer failed.',
    command: 'ask',
  },
  {
    id: 'conversations#17',
    what: 'Add an answer as a question.',
    command: 'add questions',
  },
  {
    id: 'conversations#18',
    what: 'Add an answer as a finding.',
    command: 'add findings',
  },
  {
    id: 'conversations#19',
    what: 'An answer can be used as the response to a question.',
    command: 'use answers',
  },
  {
    id: 'conversations#21',
    what: 'Read open questions an answer might address.',
    command: 'suggestions',
  },
  {
    id: 'conversations#22',
    what: 'Start or retry a suggestion check and read its state.',
    command: 'check suggestions',
  },
  {
    id: 'conversations#23',
    what: 'Dismiss an answer suggestion.',
    command: 'dismiss suggestions',
  },
  {
    id: 'conversations#25a',
    what: 'Ask the Counterparty on a finding creates a question that remembers it came from the finding.',
    command: 'add questions',
  },
  {
    id: 'conversations#26',
    what: 'The asked list shows each asked question with its number and status.',
    command: 'questions',
  },
  {
    id: 'conversations#27a',
    what: 'Under an answer an offer shows what the assistant proposes: open a page, add unresolved, or a new deal.',
    command: 'chats',
  },
  {
    id: 'conversations#28',
    what: 'A file sent in a finding chat offers Add to Sources if it is not already among the sources.',
    command: 'add sources',
  },
  {
    id: 'conversations#29', command: 'attach files',
    what: 'Attach staged files to a conversation so they can be sent together.',
    test: 'tests/host/chatFiles.test.ts > stages each typed file separately and sends both in one hosted chat',
  },
];
