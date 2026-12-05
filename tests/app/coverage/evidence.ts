import { ts } from '@ts-morph/common';
import { hostedEntry } from '../../../src/app/catalog';
import { TYPED_NAMES } from '../../../src/app/typedNames';
import type { CoverageRow } from './types';

export const typedCoverageName = (spelling: string) =>
  TYPED_NAMES.find(({ name, aliases }) => name === spelling || aliases.includes(spelling));

function property(node: ts.Node | undefined, name: string): ts.Node | undefined {
  if (!node || !ts.isObjectLiteralExpression(node)) return;
  return node.properties.find((field): field is ts.PropertyAssignment =>
    ts.isPropertyAssignment(field) && ts.isIdentifier(field.name) && field.name.text === name)?.initializer;
}

const isLiteral = (node: ts.Node | undefined, value: string) =>
  node !== undefined && ts.isStringLiteralLike(node) && node.text === value;

const isRequest = (node: ts.Node | undefined, entry: string) =>
  isLiteral(property(node, 'name'), entry) && property(node, 'input') !== undefined;

function callsEntry(node: ts.Node, entry: string): boolean {
  if (!ts.isCallExpression(node)) return false;
  const { expression, arguments: [request, rpc] } = node;
  return (ts.isPropertyAccessExpression(expression) && expression.name.text === 'dispatch' && isRequest(request, entry))
    || (isLiteral(property(rpc, 'method'), 'catalog.dispatch') && isRequest(property(rpc, 'payload'), entry));
}

function isTestCall(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return false;
  return node.expression.text === 'test' || node.expression.text === 'it';
}

// Read dispatches inside the named test, but never borrow one from another test.
function dispatches(node: ts.Node, entry: string): boolean | undefined {
  if (isTestCall(node)) return undefined;
  return callsEntry(node, entry) || ts.forEachChild(node, (child) => dispatches(child, entry));
}

function hasEvidence(node: ts.Node, name: string, entry: string): boolean | undefined {
  if (isTestCall(node) && isLiteral(node.arguments[0], name)) {
    const callback = node.arguments.find((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
    if (callback && dispatches(callback.body, entry)) return true;
  }
  return ts.forEachChild(node, (child) => hasEvidence(child, name, entry));
}

/** Check the public spelling and the dispatch in its named test without importing that test. */
export function coverageEvidenceProblem(row: CoverageRow, readSource: (file: string) => string | undefined) {
  if (!row.evidence) return;
  const { file, name, entry } = row.evidence;
  const typed = row.command && typedCoverageName(row.command);
  if (row.step !== 'public' || !typed || typed.planned || !typed.entries.includes(entry) || !hostedEntry(entry)) {
    return `${row.id}: ${entry} is not a public hosted entry for ${row.command}`;
  }
  if (!/^tests\/(?:[\w-]+\/)*[\w-]+\.test\.tsx?$/.test(file)) return `${row.id}: not a test source: ${file}`;
  const source = readSource(file);
  if (source === undefined) return `${row.id}: test source not found: ${file}`;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  if (!hasEvidence(tree, name, entry)) return `${row.id}: ${file} > ${name} does not dispatch ${entry}`;
}
