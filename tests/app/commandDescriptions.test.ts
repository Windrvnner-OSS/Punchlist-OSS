// @vitest-environment node
// Every command describes itself and its input, and says whether the window asks first (#1614).
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../../src/app/commands/all';
import { Undo } from '../../src/app/commands/undo';
import { inputSchemaOf } from '../../src/app/commandSchema';
import { VENDOR } from './vendorNamesKit';

const ALL = [...COMMANDS, Undo];

/** Every schema node under `node` that stands for a value, with the path that leads to it. */
function schemaNodes(node: any, path: string): { path: string; node: any }[] {
  if (typeof node !== 'object' || node === null) return [];
  const children: [string, unknown][] = [
    ...Object.entries<unknown>(node.properties ?? {}).map(([key, child]): [string, unknown] => [`${path}.${key}`, child]),
    ...[node.items, node.additionalProperties].map((child): [string, unknown] => [`${path}[]`, child]),
    ...[...(node.prefixItems ?? []), ...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])]
      .map((child): [string, unknown] => [path, child]),
  ];
  const below = children.flatMap(([childPath, child]) => schemaNodes(child, childPath));
  return [{ path, node }, ...below];
}

/** The nodes that name a property of an object, or an element of an array or a record: where a description belongs. */
function fieldsOf(command: { name: string }, schema: any) {
  const named = new Set<unknown>();
  const visit = (node: any) => {
    if (typeof node !== 'object' || node === null) return;
    for (const child of Object.values<any>(node.properties ?? {})) named.add(child);
    for (const child of [node.items, node.additionalProperties, ...(node.prefixItems ?? [])]) named.add(child);
    for (const child of [node.items, node.additionalProperties, ...Object.values<any>(node.properties ?? {}),
      ...(node.prefixItems ?? []), ...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])]) visit(child);
  };
  visit(schema);
  return schemaNodes(schema, command.name).filter((entry) => named.has(entry.node));
}

describe('command descriptions', () => {
  it('gives every command a one-line description and a yes or no for whether the window asks first', () => {
    for (const command of ALL) {
      expect(command.description, command.name).toMatch(/^\S[^\n]*\S$/);
      expect(typeof command.confirms, command.name).toBe('boolean');
    }
  });

  it('names no vendor in a description', () => {
    for (const command of ALL) expect(command.description, command.name).not.toMatch(VENDOR);
  });

  it('generates a JSON Schema for every command without throwing', () => {
    for (const command of ALL) expect(() => inputSchemaOf(command), command.name).not.toThrow();
  });

  it('describes every field of every input, nested fields and array items too, in no vendor name', () => {
    const missing: string[] = [];
    for (const command of ALL) {
      for (const { path, node } of fieldsOf(command, inputSchemaOf(command))) {
        const text = typeof node.description === 'string' ? node.description.trim() : '';
        if (!text || /\n/.test(text) || VENDOR.test(text)) missing.push(path);
      }
    }
    expect(missing).toEqual([]);
  });
});

// Where the window asks first, by command. `marker` is what the file shows the person: the app's confirm
// (`<AskFirst`) or the dialog or prompt that stands in for it.
const WINDOW_ASKS: { command: string; file: string; marker: string }[] = [
  { command: 'DeleteQuestion', file: 'src/ui/qa.tsx', marker: '<AskFirst' },
  { command: 'DeleteFinding', file: 'src/ui/findings.tsx', marker: '<AskFirst' },
  { command: 'RemoveFolder', file: 'src/ui/dialogs.tsx', marker: '<AskFirst' },
  { command: 'RemoveIssuesList', file: 'src/ui/deleted.tsx', marker: '<AskFirst' },
  { command: 'EditDeal', file: 'src/ui/overview.tsx', marker: '<AskFirst' },
  { command: 'DeleteDeal', file: 'src/ui/dialogs.tsx', marker: 'DeleteDealDialog' },
  { command: 'CreateDeal', file: 'src/ui/twin.tsx', marker: 'TwinConfirm' },
  { command: 'SetDealMember', file: 'src/ui/addDeal.tsx', marker: 'RemoveDealDialog' },
  { command: 'UndoLastImport', file: 'src/ui/qa.tsx', marker: 'UndoImportDialog' },
  { command: 'UseAsResponse', file: 'src/ui/answer.tsx', marker: 'ReplacePrompt' },
  { command: 'AcceptDraft', file: 'src/ui/qa.tsx', marker: 'Replace Your Text · Confirm' },
];
// Files that use `<AskFirst` for something that is not a command (a workflow, or the Store's own call).
const ASKS_NOT_A_COMMAND: Record<string, string> = {
  'src/ui/app.tsx': 'Discard an interrupted action (Store.discardOp)',
};

function uiFiles(dir = 'src/ui'): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = `${dir}/${entry.name}`;
    return entry.isDirectory() ? uiFiles(path) : /\.tsx?$/.test(path) ? [path] : [];
  });
}

describe('commands the window asks first about', () => {
  it('are exactly the commands marked as confirming', () => {
    const marked = ALL.filter((command) => command.confirms).map((command) => command.name).sort();
    expect(WINDOW_ASKS.map((ask) => ask.command).sort()).toEqual(marked);
  });

  it('are asked about where the table says', () => {
    for (const ask of WINDOW_ASKS) expect(readFileSync(ask.file, 'utf8'), ask.command).toContain(ask.marker);
  });

  it('leave no confirm in the window that the table does not list', () => {
    const known = new Set([...WINDOW_ASKS.map((ask) => ask.file), ...Object.keys(ASKS_NOT_A_COMMAND)]);
    const unlisted = uiFiles().filter((file) => readFileSync(file, 'utf8').includes('<AskFirst') && !known.has(file));
    expect(unlisted).toEqual([]);
  });
});
