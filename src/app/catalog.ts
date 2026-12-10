import { CitedValue } from '../domain/citedValue';
import { z } from 'zod';

/** Everything a caller can ask the app to do: the commands that change records and the actions that return data. */
import type { Action } from './action';
import { HostedQaApplyInput, HostedQaPreviewInput } from './actions/qaImport';
import { ACTIONS } from './actions/all';
import { hostedChecklistImportInput } from './actions/checklistImportHeld';
import { hostedPolicy, mcpEnabled, type ReferenceSlot } from './catalogPolicy';
import { inputSchemaOf } from './commandSchema';
import { nonblankDealReference } from './dealReference';
import type { Command } from './command';
import { CounterpartyInput, TypedFolderInput } from './commands/deals';
import { COMMANDS } from './commands/all';
import { Undo } from './commands/undo';
import { DismissNotice, RunNotice } from './noticeControls';
import { DiscardOperation, Retry } from './operationControls';

export type CatalogEntry = Command<any, any> | Action<any, any, any>;

type HostedEntry = CatalogEntry | typeof DiscardOperation | typeof Retry | typeof DismissNotice
  | typeof RunNotice;

const hostedEntries: HostedEntry[] = [
  ...COMMANDS, ...ACTIONS, Undo, DiscardOperation, Retry, DismissNotice, RunNotice,
];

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
  EditDeal: ['offBySwap', 'memory', 'target'],
  SetItemsOff: ['offBySwap'],
};

const replacement = z.strictObject({
  over: CitedValue.describe('The saved response before the edit'),
  typed: z.string().describe('The exact response text to replace'),
}).optional().describe('The saved base and typed response when replacing a response');

const listRemovalByNumber = z.strictObject({
  dealId: z.string().min(1).describe('The deal id or name'),
  list: z.number().int().positive().describe('The issues list number shown by findings or import issues --preview'),
});

/** What the folders flag takes, since a caller types it as a JSON list. */
const FOLDER_LIST = 'as a JSON list such as [{"path": "C:/Deal/Legal", "label": "Legal"}]';
const FOLDERS_FLAG = {
  deal: `The data room folders to add to the deal, ${FOLDER_LIST}`,
  add: `The folders to add, ${FOLDER_LIST}`,
};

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
  if (entry.name === 'CreateDeal') {
    shape.folders = z.array(TypedFolderInput).default([]).describe(FOLDERS_FLAG.deal);
  }
  if (entry.name === 'EditDeal') shape.counterparty = CounterpartyInput;
  if (entry.name === 'AddFolders') shape.folders = z.array(TypedFolderInput).min(1).describe(FOLDERS_FLAG.add);
  if (entry.name === 'AcceptDraft') shape.replacement = replacement;
  return z.strictObject(shape);
}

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

export function describeCatalog(): CatalogDescription[] {
  return hostedEntries.flatMap((entry) => {
    const { name, kind, description } = entry;
    const policy = hostedPolicy(name);
    if (!policy) return [];
    const schema: Schema = inputSchemaOf({ input: hostedInput(entry) });
    if (policy.reference) widenReference(schema, policy.reference);
    // #1739: The host presents the conflict alternatives before accepting a selection.
    const confirms = entry.confirms || name === 'ResolveConflict';
    const commandOutput = name === 'RemoveIssuesList'
      ? z.object({
        kind: z.literal('command'), opId: z.string(), unchanged: z.boolean().optional(), message: z.string().optional(),
      })
      : undefined;
    const output = commandOutput ?? (entry.kind === 'action' && 'output' in entry ? entry.output : undefined);
    return [{ name, kind, description, confirms, mcp: mcpEnabled(name), inputSchema: schema,
      ...(output ? { outputSchema: z.toJSONSchema(output) } : {}) }];
  });
}
