import path from 'node:path';
import { processTimeout } from '../deadlines';
import { at, type Ast, isAst, items, name, type Syntax } from './testChildOwnershipSyntax';

export const base = (specifier: string) => specifier.replace(/^node:/, '');
export const literals = (node?: Ast) => node?.type === 'Literal' ? name(node) : undefined;

export const loaderTargets = new Set(['require', 'module#require', 'createRequire loader', 'process#getBuiltinModule']);

function identifierTarget(syntax: Syntax, node: Ast, seen: Set<Ast>) {
  const binding = syntax.binding(node);
  if (!binding) return name(node);
  if (binding.known) return base(binding.known);
  const value = target(syntax, binding.value, seen);
  return value && binding.member ? `${value}#${binding.member}` : value;
}

function memberTarget(syntax: Syntax, node: Ast, seen: Set<Ast>) {
  const object = target(syntax, at(node, 'object'), seen);
  const key = at(node, 'property');
  const property = node.computed ? literals(key) : name(key);
  if (object === 'globalThis' && (property === 'process' || property === 'require')) return property;
  return object && property && `${object}#${property}`;
}

function callTarget(syntax: Syntax, node: Ast, seen: Set<Ast>) {
  const called = target(syntax, at(node, 'callee'), seen);
  if (called === 'module#createRequire' || called === 'createRequire') return 'createRequire loader';
  if (called?.endsWith('#bind')) return called.slice(0, -5);
  if (!called || !loaderTargets.has(called)) return undefined;
  const module = literals(items(node, 'arguments')[0]);
  return module && base(module);
}

export function target(syntax: Syntax, node?: Ast, seen = new Set<Ast>()): string | undefined {
  if (!node || seen.has(node)) return undefined;
  seen.add(node);
  switch (node.type) {
    case 'Identifier': return identifierTarget(syntax, node, seen);
    case 'MemberExpression': return memberTarget(syntax, node, seen);
    case 'CallExpression': return callTarget(syntax, node, seen);
    case 'ImportExpression': {
      const module = literals(at(node, 'source'));
      return module && base(module);
    }
    case 'AwaitExpression': return target(syntax, at(node, 'argument'), seen);
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'ChainExpression': return target(syntax, at(node, 'expression'), seen);
    default: return undefined;
  }
}

function positiveInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function constant(syntax: Syntax, node?: Ast, seen = new Set<Ast>()): Ast | undefined {
  if (!node || seen.has(node)) return undefined;
  seen.add(node);
  if (node.type !== 'Identifier') return node;
  const binding = syntax.binding(node);
  return binding?.constant ? constant(syntax, binding.value, seen) : undefined;
}

export function boundedSyncCall(syntax: Syntax, call: Ast) {
  const options = items(call, 'arguments')[2];
  if (options?.type !== 'ObjectExpression') return false;
  const properties = items(options, 'properties');
  // Reject spreads and computed keys: either could overwrite a proven timeout.
  if (properties.some((property) => property.type !== 'Property' || property.computed)) return false;
  const timeouts = properties.filter((property) => name(at(property, 'key')) === 'timeout');
  const timeout = at(timeouts[0], 'value');
  if (timeouts.length !== 1 || !timeout) return false;
  const resolved = constant(syntax, timeout);
  if (positiveInteger(resolved?.value)) return true;
  const imported = target(syntax, timeout);
  if (!imported?.endsWith('#processTimeout')) return false;
  const origin = path.posix.join(path.posix.dirname(syntax.file), imported.split('#')[0]);
  const sharedBudget = origin === 'tests/deadlines' || origin === 'tests/host/hostLifecycleHarness';
  return sharedBudget && positiveInteger(processTimeout);
}

function pathCall(syntax: Syntax, node: Ast, seen: Set<Ast>) {
  const callee = target(syntax, at(node, 'callee'));
  const args = items(node, 'arguments');
  if (args.some((arg) => forbiddenSegment(syntax, arg))) return false;
  return callee === 'path#resolve' || callee === 'url#pathToFileURL' ||
    (callee === 'path#join' && pathOnly(syntax, args[0], seen));
}

function relativeUrl(syntax: Syntax, node: Ast) {
  if (target(syntax, at(node, 'callee')) !== 'URL') return false;
  const [relative, origin] = items(node, 'arguments');
  const prefix = relative?.type === 'TemplateLiteral'
    ? (items(relative, 'quasis')[0]?.value as { cooked?: string } | undefined)?.cooked
    : literals(relative);
  return /^\.{1,2}\//.test(prefix ?? '') && !!origin && syntax.text(origin) === 'import.meta.url' &&
    !forbiddenSegment(syntax, relative);
}

export function pathOnly(syntax: Syntax, node?: Ast, seen = new Set<Ast>()): boolean {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  switch (node.type) {
    case 'Literal': return /^(?:file:\/\/|\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(name(node) ?? '');
    case 'Identifier': return pathOnly(syntax, constant(syntax, node), seen);
    case 'MemberExpression':
      return name(at(node, 'property')) === 'href' && pathOnly(syntax, at(node, 'object'), seen);
    case 'CallExpression': return pathCall(syntax, node, seen);
    case 'NewExpression': return relativeUrl(syntax, node);
    default: return false;
  }
}

function forbiddenSegment(syntax: Syntax, node?: Ast, seen = new Set<Ast>()): boolean {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (node.type === 'Identifier') {
    return forbiddenSegment(syntax, syntax.binding(node)?.value, seen);
  }
  if (node.type === 'Literal' && /(?:^|[:/])child_process(?:$|[./])/.test(name(node) ?? '')) return true;
  return Object.values(node).some((value) => {
    if (Array.isArray(value)) return value.some((entry) => isAst(entry) && forbiddenSegment(syntax, entry, seen));
    return isAst(value) && forbiddenSegment(syntax, value, seen);
  });
}
