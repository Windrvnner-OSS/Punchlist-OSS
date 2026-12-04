// @vitest-environment node
// Every command describes itself and its input, and says whether the window asks first (#1614).
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ACTIONS } from '../../src/app/actions/all';
import { CATALOG } from '../../src/app/catalog';
import { Undo } from '../../src/app/commands/undo';
import { inputSchemaOf } from '../../src/app/commandSchema';
import { VENDOR } from './vendorNamesKit';

const ALL = [...CATALOG, Undo];

type Entry = { path: string; node: any };
const entry = (path: string, node: any): Entry => ({ path, node });

/** The schema a `$ref` such as "#" or "#/$defs/name" points at in `root`. */
const resolveRef = (root: any, ref: string): any =>
  ref === '#' ? root : root.$defs?.[ref.replace('#/$defs/', '')];

/** The properties of an object schema, with the path that leads to each. */
const propertyEntries = (node: any, path: string): Entry[] =>
  Object.entries<any>(node.properties ?? {}).map(([key, child]) => entry(`${path}.${key}`, child));

/** The schemas directly below `node`: its properties, its elements and record values, and its alternatives. */
function childrenOf(root: any, node: any, path: string): Entry[] {
  const elements = [node.items, node.additionalProperties].filter(Boolean);
  const alternatives = [node.prefixItems, node.anyOf, node.oneOf, node.allOf].flatMap((list) => list ?? []);
  const referred = node.$ref ? [resolveRef(root, node.$ref)] : [];
  return [
    ...propertyEntries(node, path),
    ...elements.map((child) => entry(`${path}[]`, child)),
    ...[...alternatives, ...referred].map((child) => entry(path, child)),
  ];
}

/**
 * Every property of an object anywhere in the schema (fields of array items, unions, records and `$ref` targets too).
 * A `$ref` is followed once per path, so a schema that refers to itself ends.
 */
function propertiesOf(root: any, node: any, path: string, followed: string[] = []): Entry[] {
  const refs = node.$ref ? [...followed, node.$ref] : followed;
  if (node.$ref && followed.includes(node.$ref)) return [];
  const below = childrenOf(root, node, path).flatMap((child) => propertiesOf(root, child.node, child.path, refs));
  return [...propertyEntries(node, path), ...below];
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

  it('describes every field of every input, nested fields and fields of array items too, with no vendor name', () => {
    const missing: string[] = [];
    for (const command of ALL) {
      for (const { path, node } of propertiesOf(inputSchemaOf(command), inputSchemaOf(command), command.name)) {
        const text = typeof node.description === 'string' ? node.description.trim() : '';
        if (!text || /\n/.test(text) || VENDOR.test(text)) missing.push(path);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('the catalog', () => {
  it.each([
    ['ReadDocumentFile', 'Read the local PDF for a deal document'],
    ['ReadSheet', 'Read spreadsheet cells and formatting. Ranges past rowCount or columnCount return a typed invalid '
      + 'refusal. Page within rowCount and columnCount. Returned cells carry their resolved style, including '
      + 'synthesized citation cells and merge anchors, which use the row default, then the column default, '
      + 'then style 0.'],
  ])('describes %s as a read action', (name, description) => {
    expect(ALL.find((entry) => entry.name === name)).toMatchObject({ kind: 'action', description, confirms: false });
  });

  it('names every entry once', () => {
    const names = ALL.map((entry) => entry.name);
    expect(names.filter((name, at) => names.indexOf(name) !== at)).toEqual([]);
  });

  it('marks each entry as a command or an action', () => {
    for (const entry of ALL) expect(['command', 'action'], entry.name).toContain(entry.kind);
    expect(ALL.some((entry) => entry.kind === 'action')).toBe(true);
  });

  it('lists every action exported from src/app/actions', () => {
    const modules = import.meta.glob('../../src/app/actions/**/*.ts', { eager: true });
    const exported = Object.entries(modules)
      .filter(([file]) => !file.endsWith('/all.ts'))
      .flatMap(([, found]) => Object.values(found as object).filter((value) => value?.kind === 'action'));
    expect(exported.length).toBeGreaterThan(0);
    expect(ACTIONS).toEqual(expect.arrayContaining(exported));
    expect(ACTIONS.length).toBe(exported.length);
  });
});

describe('the schema walk', () => {
  it('follows $ref and $defs, and ends on a schema that refers to itself', () => {
    const shared = { $defs: { part: { properties: { size: {} } } }, properties: { a: { $ref: '#/$defs/part' } } };
    expect(propertiesOf(shared, shared, 'x').map((found) => found.path)).toEqual(['x.a', 'x.a.size']);
    const Tree: z.ZodType = z.object({ name: z.string(), kids: z.array(z.lazy(() => Tree)) });
    const generated = z.toJSONSchema(Tree);
    expect(propertiesOf(generated, generated, 'Tree').map((found) => found.path)).toContain('Tree.kids[].name');
  });
});

// Every shape a confirm takes in src/ui: the app's confirm, the footer that asks before leaving an import, the
// dialogs and prompts that stand in for it, and a button that asks again ("Draft 3 · confirm").
const CONFIRM_SHAPES = new RegExp([
  '<AskFirst', '<LeaveFoot', '<TwinConfirm', '<UndoImportDialog', '<RemoveDealDialog', '<DeleteDealDialog',
  '<ReplacePrompt', 'role="alertdialog"', '· Confirm', '· confirm',
].join('|'), 'g');

/** A confirm shape in a file, `count` times, and what it guards. */
interface Ask { file: string; shape: string; count: number; guards: string }
const UI = 'src/ui/';
const ask = (file: string, shape: string, guards: string, count = 1): Ask =>
  ({ file: UI + file, shape, count, guards });

/** Where the window asks first about a command: the command, and the confirm shape that guards it. */
const ASKS_OF_COMMANDS: [string, Ask][] = [
  ['DeleteQuestion', ask('questionRecordActions.tsx', '<AskFirst', 'Delete on a question')],
  ['DeleteFinding', ask('findings.tsx', '<AskFirst', 'Delete on a finding')],
  ['RemoveFolder', ask('dialogs.tsx', '<AskFirst', 'Remove a folder')],
  ['RemoveIssuesList', ask('deleted.tsx', '<AskFirst', 'Remove an issues list')],
  ['EditDeal', ask('overview.tsx', '<AskFirst', 'Swap a checklist list')],
  ['DeleteDeal', ask('app.tsx', '<DeleteDealDialog', 'Delete a deal')],
  ['CreateDeal', ask('dialogs.tsx', '<TwinConfirm', 'Create a deal that has a twin, with or without folders', 2)],
  ['SetDealMember', ask('app.tsx', '<RemoveDealDialog', 'Remove from my deals')],
  ['UndoLastImport', ask('app.tsx', '<UndoImportDialog', 'Undo the last import')],
  ['UseAsResponse', ask('answer.tsx', '<ReplacePrompt', 'Replace the response')],
  ['UseAsResponse', ask('answer.tsx', 'role="alertdialog"', 'its prompt')],
  ['UseAsResponse', ask('sidePane.tsx', 'role="alertdialog"', 'its prompt')],
  ['AcceptDraft', ask('qa.tsx', '· Confirm', 'Replace Your Text')],
  ['DraftAll', ask('qa.tsx', '· confirm', 'Draft all, in its long and short labels', 2)],
];

/** The confirms that guard something that is not a command, and what. */
const ASKS_NOT_OF_COMMANDS: Ask[] = [
  ask('app.tsx', '<AskFirst', 'Discard an interrupted action (DiscardOperation)'),
  ask('issuesList.tsx', '<LeaveFoot', 'Dropping an issues list import in progress', 2),
  ask('qaImportForm.tsx', '<LeaveFoot', 'Dropping a Q&A import in progress'),
  ask('firmChecklistRead.tsx', '<LeaveFoot', 'Dropping a checklist import in progress'),
];

const ACCOUNTED: Ask[] = [...ASKS_OF_COMMANDS.map(([, found]) => found), ...ASKS_NOT_OF_COMMANDS];

/** The confirm shapes in each source, as "file shape: count" lines, in order. */
function confirmsIn(sources: Record<string, string>): string[] {
  const lines = Object.entries(sources).flatMap(([file, source]) => {
    const counts = new Map<string, number>();
    for (const found of source.match(CONFIRM_SHAPES) ?? []) counts.set(found, (counts.get(found) ?? 0) + 1);
    return [...counts].map(([shape, count]) => `${file} ${shape}: ${count}`);
  });
  return lines.sort();
}

/** What the tables account for, in the same lines. */
const accountedLines = (): string[] => {
  const totals = new Map<string, number>();
  for (const { file, shape, count } of ACCOUNTED) {
    const key = `${file} ${shape}`;
    totals.set(key, (totals.get(key) ?? 0) + count);
  }
  return [...totals].map(([key, count]) => `${key}: ${count}`).sort();
};

function uiSources(dir = 'src/ui'): Record<string, string> {
  const files = readdirSync(dir, { withFileTypes: true }).flatMap((item): string[] => {
    const path = `${dir}/${item.name}`;
    return item.isDirectory() ? Object.keys(uiSources(path)) : /\.tsx?$/.test(path) ? [path] : [];
  });
  return Object.fromEntries(files.map((file) => [file, readFileSync(file, 'utf8')]));
}

const HOSTED_CONFIRMATIONS = ['ApplyQaImport', 'CloseSettledQuestions'];

describe('entries that ask first', () => {
  it('are exactly the commands marked as confirming', () => {
    const marked = ALL.filter((command) => command.confirms).map((command) => command.name).sort();
    const window = new Set(ASKS_OF_COMMANDS.map(([command]) => command));
    expect([...window, ...HOSTED_CONFIRMATIONS].sort()).toEqual(marked);
  });

  it('account for every confirm in the window, each occurrence', () => {
    expect(confirmsIn(uiSources())).toEqual(accountedLines());
  });

  it('notice a confirm added to a file that already has one', () => {
    const sources = uiSources();
    sources['src/ui/questionRecordActions.tsx'] += '\n{asking && <AskFirst ask="Delete?" />}';
    expect(confirmsIn(sources)).not.toEqual(accountedLines());
    expect(confirmsIn(sources)).toContain('src/ui/questionRecordActions.tsx <AskFirst: 2');
  });
});
