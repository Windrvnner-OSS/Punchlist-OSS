import { z } from 'zod';

/** Everything a caller can ask the app to do: the commands that change records and the actions that return data. */
import type { Action } from './action';
import { HostedQaApplyInput, HostedQaPreviewInput } from './actions/qaImport';
import { ACTIONS } from './actions/all';
import { hostedChecklistImportInput } from './actions/checklistImportHeld';
import { admittedPolicy, hostedPolicy, mcpEnabled, type ReferenceSlot } from './catalogPolicy';
import { inputSchemaOf } from './commandSchema';
import { nonblankDealReference } from './dealReference';
import type { Command } from './command';
import { TypedFolderInput } from './commands/deals';
import { COMMANDS } from './commands/all';
import { Undo } from './commands/undo';
import { DiscardOperation, Retry } from './operationControls';

export type CatalogEntry = Command<any, any> | Action<any, any, any>;

export const CATALOG: CatalogEntry[] = [...COMMANDS, ...ACTIONS];

type HostedEntry = CatalogEntry | typeof DiscardOperation | typeof Retry;

const hostedEntries: HostedEntry[] = [...CATALOG, Undo, DiscardOperation, Retry];

export function hostedEntry(name: string): HostedEntry | undefined {
  if (hostedPolicy(name)) return hostedEntries.find((entry) => entry.name === name);
}

// #1739: The hosted caller supplies intent. Authority and internal follow-up fields come from the host.
const internalFields: Record<string, string[]> = {
  CreateDeal: ['indexHere'],
  AddFolders: ['indexHere'],
  RestoreFolder: ['indexHere'],
  DeleteDeal: ['seen', 'typedName'],
  UseAsResponse: ['over'],
  AcceptDraft: ['replace', 'over'],
  AddDealItems: ['fresh'],
  EditDeal: ['offBySwap'],
  SetItemsOff: ['offBySwap'],
};

const replacement = z.strictObject({
  over: z.string().describe('The saved response the editor started from'),
  typed: z.string().describe('The exact text currently in the editor'),
}).optional().describe('The saved base and typed response when replacing editor text');

const listRemovalByNumber = z.strictObject({
  dealId: z.string().min(1).describe('The deal id or name'),
  list: z.number().int().positive().describe('The issues list number shown by findings or import issues --preview'),
});

export function hostedInput(entry: HostedEntry): z.ZodType {
  if (entry.name === 'RemoveIssuesList') {
    const byFile = z.strictObject({
      dealId: listRemovalByNumber.shape.dealId,
      doc: z.string().min(1).describe("The issues list's file id"),
    });
    return z.union([listRemovalByNumber, byFile]);
  }
  const checklist = hostedChecklistImportInput(entry.name);
  if (checklist) return checklist;
  if (entry.name === 'PreviewQaImport') return HostedQaPreviewInput;
  if (entry.name === 'ApplyQaImport') return HostedQaApplyInput;
  if (!(entry.input instanceof z.ZodObject)) return entry.input;
  const omitted = internalFields[entry.name];
  if (!omitted) return entry.input.strict();
  const shape: Record<string, z.ZodType> = { ...entry.input.shape };
  for (const field of omitted) delete shape[field];
  if (entry.name === 'CreateDeal') shape.folders = z.array(TypedFolderInput).default([]);
  if (entry.name === 'AddFolders') shape.folders = z.array(TypedFolderInput).min(1);
  if (entry.name === 'AcceptDraft') shape.replacement = replacement;
  return z.strictObject(shape);
}

export type CallContext = { kind: 'desktop'; window?: true } | { kind: 'outside' };
export type ClientKind = CallContext['kind'];

export interface CatalogDescription {
  name: string;
  kind: CatalogEntry['kind'];
  description: string;
  inputSchema: object;
  outputSchema?: object;
  confirms: boolean;
  /** Whether the MCP server may offer the command (#1739). */
  mcp: boolean;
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

function legacySchema(entry: HostedEntry): Schema {
  const schema: Schema = inputSchemaOf(entry);
  // #1739: In-process discovery still hides authority supplied by the window.
  if (entry.name === 'DeleteDeal') delete schema.properties?.seen;
  if (entry.name === 'AddDealItems') delete schema.properties?.fresh;
  return schema;
}

export function describeCatalog(client: ClientKind, mode: 'hosted' | 'inProcess' = 'hosted'): CatalogDescription[] {
  const hosted = mode === 'hosted';
  const entries = hosted ? hostedEntries : CATALOG;
  return entries.flatMap((entry) => {
    const { name, kind, description } = entry;
    const policy = hosted ? hostedPolicy(name) : admittedPolicy(name, client);
    if (!policy) return [];
    const schema: Schema = hosted ? inputSchemaOf({ input: hostedInput(entry) }) : legacySchema(entry);
    if (policy.reference) widenReference(schema, policy.reference);
    // #1739: The host presents the conflict alternatives before accepting a selection.
    const confirms = entry.confirms || (hosted && name === 'ResolveConflict');
    const commandOutput = name === 'RemoveIssuesList'
      ? z.object({ kind: z.literal('command'), opId: z.string(), unchanged: z.boolean().optional() })
      : undefined;
    const output = commandOutput ?? (entry.kind === 'action' && 'output' in entry ? entry.output : undefined);
    return [{ name, kind, description, confirms, mcp: mcpEnabled(name), inputSchema: schema,
      ...(output ? { outputSchema: z.toJSONSchema(output) } : {}) }];
  });
}
