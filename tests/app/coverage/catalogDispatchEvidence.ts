import { ts } from '@ts-morph/common';
import { evidenceBindings } from './evidenceBindings';

type Bindings = ReturnType<typeof evidenceBindings>;

const isLiteral = (node: ts.Expression | undefined, value: string) =>
  node !== undefined && ts.isStringLiteralLike(node) && node.text === value;

function property(node: ts.Expression | undefined, name: string): ts.Expression | undefined {
  if (!node || !ts.isObjectLiteralExpression(node)) return;
  const keys = new Set<string>();
  let value: ts.Expression | undefined;
  // Only explicit own fields can establish the request, without a spread or computed name overriding them.
  for (const field of node.properties) {
    if (!ts.isPropertyAssignment(field) && !ts.isShorthandPropertyAssignment(field)) return;
    if (!ts.isIdentifier(field.name) && !ts.isStringLiteral(field.name)) return;
    const key = field.name.text;
    if (keys.has(key)) return;
    keys.add(key);
    if (key === name && ts.isPropertyAssignment(field)) value = field.initializer;
  }
  return value && ts.isAsExpression(value) ? value.expression : value;
}

const isRequest = (node: ts.Expression | undefined, entry: string) =>
  isLiteral(property(node, 'name'), entry) && property(node, 'input') !== undefined;

const callOf = (node: ts.Expression | undefined) => node && ts.isCallExpression(node) ? node : undefined;
const awaitedCall = (node: ts.Expression | undefined) =>
  node && ts.isAwaitExpression(node) ? callOf(node.expression) : undefined;

function realInvocation(call: ts.CallExpression, entry: string, bindings: Bindings) {
  const { expression, arguments: [request, rpc] } = call;
  if (ts.isPropertyAccessExpression(expression) && expression.name.text === 'dispatch') {
    const factory = callOf(bindings.constValue(expression.expression));
    return factory && bindings.importFrom(factory.expression, 'createCatalogSession') === 'src/app/dispatchCatalog'
      && (!factory.arguments[3] || isLiteral(factory.arguments[3], 'hosted'))
      && isRequest(bindings.constValue(request), entry);
  }
  const factory = callOf(bindings.constValue(expression));
  const envelope = bindings.constValue(rpc);
  return factory && bindings.importFrom(factory.expression, 'createCatalogPeer') === 'src/host/catalogPeer'
    && isLiteral(property(envelope, 'method'), 'catalog.dispatch')
    && isRequest(bindings.constValue(property(envelope, 'payload')), entry);
}

function assertedInvocation(call: ts.CallExpression | undefined, block: ts.Block, bindings: Bindings) {
  if (!call || !ts.isPropertyAccessExpression(call.expression)) return;
  if (!['toEqual', 'toMatchObject', 'toBe'].includes(call.expression.name.text)) return;
  const assertion = callOf(call.expression.expression);
  if (!assertion || bindings.importFrom(assertion.expression, 'expect') !== 'vitest') return;
  const observed = bindings.constValue(assertion.arguments[0]);
  // A test cannot borrow a dispatch made outside its own assertion block.
  if (observed && observed.pos >= block.pos && observed.end <= block.end) return awaitedCall(observed);
}

function callbackBlock(node: ts.Expression | undefined) {
  if (node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isBlock(node.body)) return node.body;
}

function harnessBlock(call: ts.CallExpression | undefined, bindings: Bindings) {
  if (call && (
    bindings.importFrom(call.expression, 'withCatalogHost') === 'tests/desktop/dispatchCatalogFixture'
    || bindings.importFrom(call.expression, 'usingWindow') === 'tests/app/windowRecordCatalogFixture'
  )) return callbackBlock(call.arguments[0]);
}

// Evidence is a direct assertion in a test block or an awaited fixture callback, not arbitrary source execution.
function assertsDispatch(block: ts.Block, entry: string, bindings: Bindings): boolean {
  for (const statement of block.statements) {
    if (ts.isThrowStatement(statement) || ts.isReturnStatement(statement)) return false;
    if (ts.isExpressionStatement(statement)) {
      const invocation = assertedInvocation(callOf(statement.expression), block, bindings);
      if (invocation && realInvocation(invocation, entry, bindings)) return true;
      const nested = harnessBlock(awaitedCall(statement.expression), bindings);
      if (nested && assertsDispatch(nested, entry, bindings)) return true;
    }
    if (ts.isTryStatement(statement) && assertsDispatch(statement.tryBlock, entry, bindings)) return true;
  }
  return false;
}

function namedTestDispatches(
  scope: ts.SourceFile | ts.Block, name: string, entry: string, bindings: Bindings,
): boolean {
  for (const statement of scope.statements) {
    if (!ts.isExpressionStatement(statement)) continue;
    const call = callOf(statement.expression);
    if (!call) continue;
    const body = callbackBlock(call.arguments[1]);
    if (!body) continue;
    if (bindings.importFrom(call.expression, 'describe') === 'vitest') {
      if (namedTestDispatches(body, name, entry, bindings)) return true;
    } else {
      const isTest = bindings.importFrom(call.expression, 'test') === 'vitest'
        || bindings.importFrom(call.expression, 'it') === 'vitest';
      if (isTest && isLiteral(call.arguments[0], name) && assertsDispatch(body, entry, bindings)) return true;
    }
  }
  return false;
}

export function hasCatalogDispatch(tree: ts.SourceFile, name: string, entry: string): boolean {
  return namedTestDispatches(tree, name, entry, evidenceBindings(tree));
}
