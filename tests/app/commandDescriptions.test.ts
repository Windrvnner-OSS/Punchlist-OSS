// @vitest-environment node
// Every command describes itself and its input, and says whether approval is required (#1614).
import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ACTIONS } from '../../src/app/actions/all';
import { CATALOG } from '../fixtures/catalogEntries';
import { describeCatalog } from '../../src/app/catalog';
import { inputSchemaOf } from '../../src/app/commandSchema';
import { SERVICE_NAME } from './vendorNamesKit';

const ALL = CATALOG;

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

/** Compare the publisher to the declared input, including properties on alternative branches and array entries. */
function shapeOf(root: object) {
  const fields = (node: any, path: string, followed: Set<string>): string[] => {
    const next = new Set(followed);
    if (typeof node.$ref === 'string') {
      if (next.has(node.$ref)) return [];
      next.add(node.$ref);
    }
    const required = [...(node.required ?? [])].sort().join(',');
    const signature = JSON.stringify([path, node.type, required, node.const, node.enum]);
    return [signature, ...childrenOf(root, node, path).flatMap((child) => fields(child.node, child.path, next))];
  };
  return fields(root, 'input', new Set()).sort();
}

describe('command descriptions', () => {
  it('publishes the fields, required names and types declared by every input', () => {
    const empty: string[] = [];
    for (const command of ALL) {
      const declared = z.toJSONSchema(command.input, { io: 'input' });
      const published = inputSchemaOf(command);
      expect(shapeOf(published), command.name).toEqual(shapeOf(declared));
      if (declared.type === 'object' && !Object.keys(declared.properties ?? {}).length) empty.push(command.name);
    }
    expect(empty.sort()).toEqual(['AppStatus', 'ListFailures']);
    const chat = describeCatalog().find(({ name }) => name === 'Chat');
    expect(chat?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        message: { type: 'string' },
        wait: { type: 'boolean' },
        attachments: {
          type: 'array',
          items: {
            type: 'object', required: ['doc', 'docId'],
            properties: { doc: { type: 'string' }, docId: { type: 'string' } },
          },
        },
      },
    });
  });

  it('gives every command a one-line description and a yes or no for whether approval is required', () => {
    for (const command of ALL) {
      expect(command.description, command.name).toMatch(/^\S[^\n]*\S$/);
      expect(typeof command.confirms, command.name).toBe('boolean');
    }
  });

  it('names no default service name in a description, and may name a provider', () => {
    for (const command of ALL) expect(command.description, command.name).not.toMatch(SERVICE_NAME);
  });

  it('generates a JSON Schema for every command without throwing', () => {
    for (const command of ALL) expect(() => inputSchemaOf(command), command.name).not.toThrow();
  });

  it('describes every field of every input, nested fields and fields of array items too, with no default service name', () => {
    const missing: string[] = [];
    for (const command of ALL) {
      for (const { path, node } of propertiesOf(inputSchemaOf(command), inputSchemaOf(command), command.name)) {
        const text = typeof node.description === 'string' ? node.description.trim() : '';
        if (!text || /\n/.test(text) || SERVICE_NAME.test(text)) missing.push(path);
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

  it('lists every public action exported from src/app/actions', async () => {
    const files = readdirSync(new URL('../../src/app/actions', import.meta.url), { recursive: true, encoding: 'utf8' });
    const sources = files.filter((file) => file.endsWith('.ts') && file !== 'all.ts' && file !== 'ask.ts');
    const modules = await Promise.all(sources.map((file) =>
      import(new URL(`../../src/app/actions/${file}`, import.meta.url).href)));
    const exported = modules.flatMap((found) => Object.values(found).filter((value) =>
      value !== null && typeof value === 'object' && 'kind' in value && value.kind === 'action'));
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
