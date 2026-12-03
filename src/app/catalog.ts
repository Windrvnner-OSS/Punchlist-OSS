/** Everything a caller can ask the app to do: the commands that change records and the actions that return data. */
import type { Action } from './action';
import { ACTIONS } from './actions/all';
import { admittedPolicy, type ReferenceSlot } from './catalogPolicy';
import { inputSchemaOf } from './commandSchema';
import { nonblankDealReference } from './dealReference';
import type { Command } from './command';
import { COMMANDS } from './commands/all';

export type CatalogEntry = Command<any, any> | Action<any, any, any>;

export const CATALOG: CatalogEntry[] = [...COMMANDS, ...ACTIONS];

export type CallContext = { kind: 'desktop' | 'outside' };
export type ClientKind = CallContext['kind'];

export interface CatalogDescription {
  name: string;
  kind: CatalogEntry['kind'];
  description: string;
  inputSchema: object;
  confirms: boolean;
}

type Schema = {
  type?: string;
  pattern?: string;
  minLength?: number;
  properties?: Record<string, Schema>;
  anyOf?: Schema[];
};

function widenReference(schema: Schema, slot: ReferenceSlot) {
  const field = schema.properties?.[slot];
  for (const choice of field?.anyOf ?? (field ? [field] : [])) {
    // #1739: The literal empty alternative still addresses a firm-list conflict.
    if (choice.type !== 'string' || 'const' in choice) continue;
    delete choice.minLength;
    choice.pattern = nonblankDealReference.source;
  }
  for (const alternative of schema.anyOf ?? []) widenReference(alternative, slot);
}

export function describeCatalog(client: ClientKind): CatalogDescription[] {
  return CATALOG.flatMap((entry) => {
    const { name, kind, description, confirms } = entry;
    const policy = admittedPolicy(name, client);
    if (!policy) return [];
    const schema: Schema = inputSchemaOf(entry);
    if (policy.reference) widenReference(schema, policy.reference);
    // #1739: Only the existing confirmation flow may supply the deletion snapshot.
    if (name === 'DeleteDeal') delete schema.properties?.seen;
    // #1739: The creation follow-up owns the flag that suppresses Undo.
    if (name === 'AddDealItems') delete schema.properties?.fresh;
    return [{ name, kind, description, confirms, inputSchema: schema }];
  });
}
