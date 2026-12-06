import { sessionActions } from './sessionActions';
import type { CoverageRow } from './types';

const sessionReadsAndActions: CoverageRow[] = [
  {
    id: 'shell#usage',
    what: 'Read this PC’s model usage runs and totals by model, call kind and run.',
    command: 'usage',
  },
  {
    id: 'shell#A2',
    what: 'Add a deal from the shared folder to my deals.',
    command: 'join deals',
    test: 'tests/app/actionConfirmation.test.ts > membership previews removal',
  },
  {
    id: 'shell#A3',
    what: 'List and filter all shared deals, with membership and closing status.',
    command: 'deals',
  },
  {
    id: 'shell#A4',
    what: 'See my deals grouped as live, monitoring, pitches and closed, with counts and twin labels.',
    command: 'deals',
  },
  {
    id: 'shell#A6',
    what: 'Remove a deal from my deals after a confirmation, with Undo.',
    command: 'join deals',
  },
  {
    id: 'shell#A7',
    what: 'Rename a deal or move it between groups, including archiving it.',
    command: 'edit deals',
  },
  {
    id: 'shell#A8',
    what: 'Delete a deal for good after typing its name and confirming twice.',
    command: 'delete deals',
  },
  {
    id: 'shell#A9',
    what: 'Create a deal from a name, counterparty and product, sector or technology.',
    command: 'add deals',
  },
  {
    id: 'shell#A10',
    what: 'Create a deal together with its data room folders and start indexing.',
    command: 'add deals',
  },
  {
    id: 'shell#A10b',
    what: 'Warn when a new deal points at a data room that an existing deal already uses.',
    command: 'add folders',
  },
  {
    id: 'shell#A11',
    what: 'Remove a data room folder from a deal after a confirmation.',
    command: 'remove folders',
  },
  {
    id: 'shell#A11b',
    what: 'Restore a removed data room folder.',
    command: 'restore folders',
  },
  {
    id: 'shell#A11c',
    what: 'Edit the label of a data room folder.',
    command: 'edit deals',
  },
  {
    id: 'shell#A12',
    what: 'Read the app version.',
    command: 'status',
  },
  {
    id: 'shell#A13',
    what: 'Read the signed-in account.',
    command: 'status',
  },
  {
    id: 'shell#A16',
    what: 'See the list of models and choose the default model.',
    command: 'model',
  },
  {
    id: 'shell#A18',
    what: 'See sign-in state and waiting requests, or sign in with an API key or single sign-on.',
    command: 'login',
  },
  {
    id: 'shell#A19',
    what: 'Sign in during first setup with an API key or single sign-on.',
    command: 'login',
  },
  {
    id: 'shell#A20',
    what: 'Sign in when the install is read-only because nobody is signed in.',
    command: 'login',
  },
  {
    id: 'shell#A20b',
    what: 'See that the app is read-only because nobody is signed in.',
    command: 'status',
  },
  {
    id: 'shell#A21',
    what: 'See and switch the shared Punchlist folder, choosing a folder or using it anyway.',
    command: 'team',
  },
  {
    id: 'shell#A24',
    what: 'See the network, shared folder, intelligence and sync state and the stale sync notice.',
    command: 'status',
  },
  {
    id: 'shell#A27',
    what: 'Retry an interrupted action.',
    command: 'retry',
  },
  {
    id: 'shell#A27b',
    what: 'Discard an interrupted action after a confirmation.',
    command: 'discard',
  },
  {
    id: 'shell#A28b',
    what: 'Dismiss a notice, including a kept recovery notice saved on this PC.',
    command: 'dismiss notices',
  },
  {
    id: 'shell#A28c',
    what: "Run the action a notice offers, such as Retry now or Reload.",
    command: 'run notices',
  },
  {
    id: 'shell#A27c',
    what: 'See the list of interrupted actions.',
    command: 'status',
  },
  {
    id: 'shell#A28',
    what: 'Undo an action using its operation identifier.',
    command: 'undo',
  },
  {
    id: 'shell#A29',
    what: 'Restore a deleted question.',
    command: 'restore questions',
  },
  {
    id: 'shell#A29b',
    what: 'Restore a deleted finding.',
    command: 'restore findings',
  },
  {
    id: 'shell#A29c',
    what: 'Restore a deleted version of a record.',
    command: 'restore versions',
  },
  {
    id: 'shell#A29d',
    what: 'Remove an imported issues list.',
    command: 'remove issues',
  },
  {
    id: 'shell#A29e',
    what: 'See what can be put back: deleted questions, findings, versions and issues lists.',
    command: 'deleted',
  },
  {
    id: 'shell#A30',
    what: 'Read whether a document is cached.',
    command: 'docs',
  },
  {
    id: 'shell#A31',
    what: 'Stop the local host after saving work, optionally starting it again from this build.',
    command: 'stop host',
  },
];

/** Setup, deal membership, status and operation commands. */
export const session: CoverageRow[] = [...sessionReadsAndActions, ...sessionActions];
