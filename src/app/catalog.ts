/** Everything a caller can ask the app to do: the commands that change records and the actions that return data. */
import type { Action } from './action';
import { ACTIONS } from './actions/all';
import type { Command } from './command';
import { COMMANDS } from './commands/all';
import { Undo } from './commands/undo';

export type CatalogEntry = Command<any, any> | Action<any, any, any>;

export const CATALOG: CatalogEntry[] = [
  ...COMMANDS.filter(({ name }) => name !== 'WriteFamilyLinks'),
  Undo,
  ...ACTIONS,
];
