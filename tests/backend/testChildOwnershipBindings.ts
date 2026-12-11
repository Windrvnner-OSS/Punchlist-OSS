import path from 'node:path';
import { processTimeout } from '../deadlines';
import { at, type Ast, isAst, items, name, type Syntax, unwrap } from './testChildOwnershipSyntax';

export const base = (specifier: string) => specifier.replace(/^node:/, '');
export function literals(node?: Ast) {
  const value = unwrap(node);
  return value?.type === 'Literal' ? name(value) : undefined;
}


export const loaderTargets = new Set(['require', 'module#require', 'createRequire loader', 'process#getBuiltinModule']);

const globalNames = new Set(['global', 'globalThis', 'self', 'window']);

function propertyTarget(object?: string, property?: string) {
  if (object === 'globalThis' && property) {
    if (globalNames.has(property)) return object;
    if (property === 'process') return property;
  }
  return object && property && `${object}#${property}`;
}

export function propertyName(syntax: Syntax, node: Ast, key: 'key' | 'property') {
  const property = at(node, key);
  if (!node.computed) return name(property);
  const value = constant(syntax, property);
  if (value?.type === 'TemplateLiteral' && !items(value, 'expressions').length) {
    return (items(value, 'quasis')[0]?.value as { cooked?: string } | undefined)?.cooked;
  }
  return literals(value);
}

function mockOriginal(syntax: Syntax, factory: Ast, seen: Set<Ast>) {
  const module = literals(items(factory, 'arguments')[0]);
  const callee = target(syntax, at(factory, 'callee'), seen);
  if (module && base(module) === 'child_process' && /^(?:vitest#)?vi(?:test)?#(?:mock|doMock)$/.test(callee ?? '')) {
    return 'child_process mock original';
  }
}

function identifierTarget(syntax: Syntax, node: Ast, seen: Set<Ast>) {
  const binding = syntax.binding(node);
  if (!binding) {
    const local = name(node);
    return local && globalNames.has(local) ? 'globalThis' : local;
  }
  if (binding.known) return base(binding.known);
  if (binding.mockFactory) return mockOriginal(syntax, binding.mockFactory, seen);
  let value = target(syntax, binding.value, seen);
  for (const property of binding.properties ?? []) value = propertyTarget(value, propertyName(syntax, property, 'key'));
  return value;
}

function memberTarget(syntax: Syntax, node: Ast, seen: Set<Ast>) {
  return propertyTarget(target(syntax, at(node, 'object'), seen), propertyName(syntax, node, 'property'));
}

function callTarget(syntax: Syntax, node: Ast, seen: Set<Ast>) {
  const called = target(syntax, at(node, 'callee'), seen);
  if (called === 'child_process mock original') return 'production child_process';
  if (called === 'module#createRequire' || called === 'createRequire') return 'createRequire loader';
  if (called?.endsWith('#bind')) return called.slice(0, -5);
  if (!called || !loaderTargets.has(called)) return undefined;
  const module = literals(items(node, 'arguments')[0]);
  return module && base(module);
}

export function target(syntax: Syntax, node?: Ast, seen = new Set<Ast>()): string | undefined {
  node = unwrap(node);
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
    default: return undefined;
  }
}

function positiveInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function constant(syntax: Syntax, node?: Ast, seen = new Set<Ast>()): Ast | undefined {
  node = unwrap(node);
  if (!node || seen.has(node)) return undefined;
  seen.add(node);
  if (node.type !== 'Identifier') return node;
  const binding = syntax.binding(node);
  return binding?.constant && !binding.properties ? constant(syntax, binding.value, seen) : undefined;
}

export function boundedSyncCall(syntax: Syntax, call: Ast) {
  const options = unwrap(items(call, 'arguments')[2]);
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
  const [relative, origin] = items(node, 'arguments').map(unwrap);
  const prefix = relative?.type === 'TemplateLiteral'
    ? (items(relative, 'quasis')[0]?.value as { cooked?: string } | undefined)?.cooked
    : literals(relative);
  return /^\.{1,2}\//.test(prefix ?? '') && !!origin && syntax.text(origin) === 'import.meta.url' &&
    !forbiddenSegment(syntax, relative);
}

export function pathOnly(syntax: Syntax, node?: Ast, seen = new Set<Ast>()): boolean {
  node = unwrap(node);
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
