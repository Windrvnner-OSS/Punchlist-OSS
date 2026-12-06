import { ACTIONS } from '../../src/app/actions/all';
import type { CatalogEntry } from '../../src/app/catalog';
import { COMMANDS } from '../../src/app/commands/all';

export const CATALOG: CatalogEntry[] = [...COMMANDS, ...ACTIONS];
