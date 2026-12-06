import type { CoverageRow } from './types';

export const sessionActions: CoverageRow[] = [
  {
    id: 'shell#B17',
    what: 'Patch the default model used for my calls.',
    command: 'model',
  },
  {
    id: 'shell#B19',
    what: 'Read whether signed in, first setup, single sign-on and API key are on, and any problem.',
    command: 'status',
  },
  {
    id: 'shell#B20',
    what: 'Start single sign-on through the provider page.',
    command: 'login',
  },
  {
    id: 'shell#B21',
    what: 'Validate and store a pasted API key.',
    command: 'login',
  },
  {
    id: 'shell#B22',
    what: 'Read the connected shared folder, its offers and whether it is missing.',
    command: 'team',
  },
  {
    id: 'shell#B24',
    what: 'Switch the shared folder to a given path and restart the backend.',
    command: 'team',
  },
  {
    id: 'shell#B28',
    what: 'Retry an operation by id.',
    command: 'retry',
  },
  {
    id: 'shell#B28b',
    what: 'Undo an operation by id.',
    command: 'undo',
  },
  {
    id: 'shell#B28c',
    what: 'Discard an operation by id.',
    command: 'discard',
  },
  {
    id: 'shell#B31',
    what: 'Re-read the checklist standing for a deal.',
    command: 'items',
  },
  {
    id: 'shell#B32',
    what: 'Start a check of everything in a deal.',
    command: 'check',
  },
  {
    id: 'shell#B33',
    what: 'Resume indexing a deal.',
    command: 'index',
  },
  {
    id: 'shell#B34',
    what: 'Refresh last checked, check running and ended state of a deal.',
    command: 'status',
  },
];
