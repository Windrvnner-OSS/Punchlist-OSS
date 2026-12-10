// Find explicit Vitest budgets in declarations and configuration, not arbitrary numbers in test data.
import { globSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync, Visitor } from 'vite';

const tests = new Set(['it', 'test', 'describe', 'suite']);
const hooks = new Set(['beforeAll', 'afterAll', 'beforeEach', 'afterEach']);
const timeoutKey = new Set(['timeout']);
const configKeys = new Set(['testTimeout', 'hookTimeout']);
const keyName = (node) => node.type === 'Identifier' ? node.name : node.value;
const processBudget = Symbol('processTimeout from tests/deadlines');
const callback = (node) =>
  ['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration'].includes(node?.type);

function unwrap(node) {
  while (node && ['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression',
    'TSTypeAssertion', 'ParenthesizedExpression'].includes(node.type)) node = node.expression;
  return node;
}

function arrayExpression(node, scope, seen = new Set()) {
  node = unwrap(node);
  if (node?.type === 'ArrayExpression') return { node, scope };
  if (node?.type !== 'Identifier') return;
  const binding = bindingScope(scope, node.name);
  const value = binding?.values.get(node.name);
  if (!value || seen.has(value)) return;
  return arrayExpression(value, binding, seen.add(value));
}

function callPath(node, scope, arrays = new Set()) {
  node = unwrap(node);
  if (!node) return [];
  if (node.type === 'MemberExpression') {
    const key = keyName(node.property);
    const array = node.computed && node.property.type === 'Literal' && arrayExpression(node.object, scope);
    if (array) {
      if (arrays.has(array.node)) return [];
      const path = callPath(array.node.elements[key], array.scope, new Set(arrays).add(array.node));
      return [{ path, scope: array.scope }];
    }
    return [...callPath(node.object, scope, arrays), key];
  }
  if (node.type === 'CallExpression') return callPath(node.callee, scope, arrays);
  if (node.type === 'TaggedTemplateExpression') return callPath(node.tag, scope, arrays);
  return node.type === 'Identifier' ? [node.name] : [];
}

function importedPath(env, reference, tail, seen) {
  const { from, name } = reference;
  const path = name ? [name, ...tail] : tail;
  if (from === 'vitest') return path;
  if (from.startsWith('.') && localPath(env.file, from) === 'tests/deadlines' && path[0] === 'processTimeout') {
    return [processBudget, ...path.slice(1)];
  }
  const [head, ...rest] = path;
  const target = head && env.load(from);
  return target ? exportedPath(target, head, rest, seen) : [];
}

function exportedPath(env, name, tail, seen) {
  const key = `${env.file}:export:${name}`;
  if (seen.has(key)) return [];
  const visited = new Set(seen).add(key);
  const reference = env.exports.get(name);
  if (reference?.from) return importedPath(env, reference, tail, visited);
  if (reference?.expression) return vitestCall([...callPath(reference.expression, env.top), ...tail], env, visited);
  if (reference) return vitestCall([reference.name, ...tail], env, visited);
  for (const from of env.stars) {
    const path = importedPath(env, { from, name }, tail, visited);
    if (path.length) return path;
  }
  return [];
}

function bindingScope(scope, name) {
  for (let current = scope; current; current = current.parent) {
    if (current.values.has(name)) return current;
  }
}

function vitestCall([head, ...tail], env, seen = new Set(), scope = env.top) {
  if (!head) return [];
  if (typeof head === 'object') return vitestCall([...head.path, ...tail], env, seen, head.scope);
  const binding = bindingScope(scope, head);
  const key = `${env.file}:local:${binding?.id ?? 0}:${head}`;
  if (seen.has(key)) return [];
  const visited = new Set(seen).add(key);
  if (binding) return vitestCall([...callPath(binding.values.get(head), binding), ...tail], env, visited, binding);
  const imported = env.imports.get(head);
  if (imported) return importedPath(env, imported, tail, visited);
  return [head, ...tail];
}

function inspectExportedOptions(env, name, inspect, seen) {
  const key = `${env.file}:options-export:${name}`;
  if (seen.has(key)) return;
  seen.add(key);
  const reference = env.exports.get(name);
  if (reference?.from) {
    const target = env.load(reference.from);
    return target && inspectExportedOptions(target, reference.name, inspect, seen);
  } else if (reference) {
    return inspect(reference.expression ?? { type: 'Identifier', name: reference.name }, env, env.top);
  } else {
    for (const from of env.stars) {
      const target = env.load(from);
      if (target && inspectExportedOptions(target, name, inspect, seen)) return true;
    }
  }
}

function inspectNamedOptions(name, env, scope, inspect, seen) {
  const binding = bindingScope(scope, name);
  const key = `${env.file}:options:${binding?.id}:${name}`;
  if (seen.has(key)) return;
  seen.add(key);
  if (binding) {
    return inspect(binding.values.get(name), env, binding);
  }
  const imported = env.imports.get(name);
  if (!imported?.name) return;
  const target = env.load(imported.from);
  return target && inspectExportedOptions(target, imported.name, inspect, seen);
}

function inspectMember(node, env, scope, inspect, seen) {
  const object = unwrap(node.object);
  if (node.computed && node.property.type !== 'Literal') return;
  const name = keyName(node.property);
  const pickMember = (value, from, binding) => {
    value = unwrap(value);
    if (value?.type !== 'ObjectExpression') return;
    const property = value.properties.find((entry) => entry.type === 'Property' && keyName(entry.key) === name);
    if (property) return inspect(property.value, from, binding);
  };
  if (object?.type === 'ObjectExpression') return pickMember(object, env, scope);
  if (object?.type !== 'Identifier') return;
  if (bindingScope(scope, object.name)) return inspectNamedOptions(object.name, env, scope, pickMember, seen);
  const imported = env.imports.get(object.name);
  const target = imported && !imported.name && env.load(imported.from);
  return target && inspectExportedOptions(target, name, inspect, seen);
}

function inspectOptions(node, keys, add, env, scope, seen = new Set(), onUnknown = add) {
  node = unwrap(node);
  if (!node) return;
  const inspect = (value, from = env, binding = scope) =>
    inspectOptions(value, keys, add, from, binding, seen, onUnknown);
  if (node.type === 'Identifier' && inspectNamedOptions(node.name, env, scope, inspect, seen)) return true;
  if (node.type === 'MemberExpression' && inspectMember(node, env, scope, inspect, seen)) return true;
  if (node.type === 'ConditionalExpression') {
    inspectOptions(node.consequent, keys, add, env, scope, new Set(seen));
    inspectOptions(node.alternate, keys, add, env, scope, new Set(seen));
    return true;
  }
  if (node.type !== 'ObjectExpression') {
    onUnknown(node, scope, env);
    return onUnknown === add;
  }
  for (const property of node.properties) {
    if (property.type === 'SpreadElement') inspectOptions(property.argument, keys, add, env, scope, seen);
    if (property.type === 'Property' && keys.has(keyName(property.key))) add(property.value, scope, env);
  }
  return true;
}

function expandArguments(elements, scope, add, seen = new Set()) {
  const args = [];
  for (const element of elements) {
    if (element?.type !== 'SpreadElement') {
      args.push(element);
      continue;
    }
    const array = arrayExpression(element.argument, scope);
    if (!array || seen.has(array.node)) {
      add(element, scope);
      return;
    }
    const expanded = expandArguments(array.node.elements, array.scope, add, new Set(seen).add(array.node));
    if (!expanded) return;
    args.push(...expanded);
  }
  return args;
}

function inDeclaration(call, env, add, scope) {
  let [name, member] = vitestCall(callPath(call.callee, scope), env, new Set(), scope);
  let elements = call.arguments;
  if (name === 'Reflect' && member === 'apply') {
    [name, member] = vitestCall(callPath(elements[0], scope), env, new Set(), scope);
    if (!deadlineDeclaration(name, member)) return;
    const array = arrayExpression(elements[2], scope);
    if (!array) {
      if (elements[2]) add(elements[2], scope);
      return;
    }
    elements = array.node.elements;
    scope = array.scope;
  }
  if (!deadlineDeclaration(name, member)) return;
  const args = expandArguments(elements, scope, add);
  if (!args) return;
  if (name === 'vi' && member === 'setConfig') inspectOptions(args[0], configKeys, add, env, scope);
  if (hooks.has(name)) {
    if (args[1]) add(args[1], scope);
    return;
  }
  if (!tests.has(name)) return;
  inspectTestArguments(args, env, add, scope);
}

function deadlineDeclaration(name, member) {
  return tests.has(name) || hooks.has(name) || (name === 'vi' && member === 'setConfig');
}

function inspectTestArguments(args, env, add, scope) {
  const second = unwrap(args[1]);
  const third = unwrap(args[2]);
  if (!second) return;
  const ignoreUnknown = () => undefined;
  const callbackFirst = isCallback(second, env, scope);
  if (!callbackFirst && inspectOptions(second, timeoutKey, add, env, scope, new Set(), ignoreUnknown)) return;
  if (!third) {
    if (!callbackFirst) inspectOptions(second, timeoutKey, add, env, scope);
    return;
  }
  if (inspectOptions(third, timeoutKey, add, env, scope, new Set(), ignoreUnknown)) return;
  const sharedBudget = third.type === 'Identifier'
    && vitestCall([third.name], env, new Set(), scope)[0] === processBudget;
  if (isCallback(third, env, scope)
    || (second.type === 'CallExpression' && third.type === 'Identifier' && !sharedBudget)) {
    inspectOptions(second, timeoutKey, add, env, scope);
  } else add(third, scope);
}

function isCallback(node, env, scope, seen = new Set()) {
  node = unwrap(node);
  if (callback(node)) return true;
  const inspect = (value, from, binding) => isCallback(value, from, binding, seen);
  if (node?.type === 'Identifier') return inspectNamedOptions(node.name, env, scope, inspect, seen);
  if (node?.type === 'MemberExpression') return inspectMember(node, env, scope, inspect, seen);
  if (node?.type === 'ConditionalExpression') {
    return isCallback(node.consequent, env, scope, new Set(seen))
      && isCallback(node.alternate, env, scope, new Set(seen));
  }
  return false;
}

function collectImports(statement, imports) {
  const from = statement.source.value;
  for (const specifier of statement.specifiers) {
    const name = specifier.type === 'ImportSpecifier' ? keyName(specifier.imported)
      : specifier.type === 'ImportDefaultSpecifier' ? 'default' : undefined;
    imports.set(specifier.local.name, { from, name });
  }
}

function collectNamedExports(statement, exports) {
  for (const specifier of statement.specifiers) {
    exports.set(keyName(specifier.exported), {
      from: statement.source?.value,
      name: keyName(specifier.local),
    });
  }
  for (const { id } of statement.declaration?.declarations ?? []) {
    if (id.type === 'Identifier') exports.set(id.name, { name: id.name });
  }
  const { declaration } = statement;
  if (declaration?.type === 'FunctionDeclaration' && declaration.id) {
    exports.set(declaration.id.name, { name: declaration.id.name });
  }
}

function collectBindings(program, env) {
  for (const statement of program.body) {
    if (statement.type === 'ImportDeclaration') collectImports(statement, env.imports);
    if (statement.type === 'ExportNamedDeclaration') collectNamedExports(statement, env.exports);
    if (statement.type === 'ExportDefaultDeclaration') {
      env.exports.set('default', { expression: statement.declaration });
    }
    if (statement.type === 'ExportAllDeclaration') {
      const from = statement.source.value;
      if (statement.exported) env.exports.set(keyName(statement.exported), { from });
      else env.stars.push(from);
    }
  }
}

function localPath(file, from) {
  return posix.join(posix.dirname(file), from).replace(/\.[cm]?[jt]sx?$/, '');
}

function bindPattern(pattern, scope, initializer) {
  if (pattern.type === 'Identifier') scope.values.set(pattern.name, initializer);
  if (pattern.type === 'AssignmentPattern') bindPattern(pattern.left, scope);
  if (pattern.type === 'RestElement') bindPattern(pattern.argument, scope);
  if (pattern.type === 'ObjectPattern') {
    bindObjectPattern(pattern, scope, initializer);
  }
  if (pattern.type === 'ArrayPattern') {
    for (const element of pattern.elements) if (element) bindPattern(element, scope);
  }
}

// Destructuring a named member creates the same alias as assigning that member directly.
function bindObjectPattern(pattern, scope, initializer) {
  for (const property of pattern.properties) {
    if (property.type !== 'Property') {
      bindPattern(property, scope);
      continue;
    }
    const knownKey = !property.computed || property.key.type === 'Literal';
    const member = initializer && knownKey
      ? { type: 'MemberExpression', object: initializer, property: property.key }
      : undefined;
    bindPattern(property.value, scope, member);
  }
}

function collectScopedNodes(program, top, suiteWide) {
  let scope = top;
  let id = 0;
  const nodes = [];
  const enter = () => { scope = { id: ++id, values: new Map(), parent: scope }; };
  const leave = () => { scope = scope.parent; };
  const enterFunction = (node) => {
    enter();
    if (node.id) bindPattern(node.id, scope);
    for (const param of node.params) bindPattern(param, scope);
  };
  new Visitor({
    BlockStatement: enter,
    'BlockStatement:exit': leave,
    ArrowFunctionExpression: enterFunction,
    'ArrowFunctionExpression:exit': leave,
    FunctionExpression: enterFunction,
    'FunctionExpression:exit': leave,
    FunctionDeclaration(node) {
      if (node.id) bindPattern(node.id, scope, node);
      enterFunction(node);
    },
    'FunctionDeclaration:exit': leave,
    VariableDeclarator(node) { bindPattern(node.id, scope, node.init); },
    CallExpression(node) {
      if (node.arguments.length) nodes.push({ node, scope });
    },
    Property(node) {
      const value = unwrap(node.value);
      const staticOptions = ['ObjectExpression', 'ConditionalExpression'].includes(value?.type);
      if (keyName(node.key) === 'test' && (suiteWide || staticOptions)) {
        nodes.push({ node, scope });
      }
    },
  }).visit(program);
  return nodes;
}

function sourceNames(file, program, load) {
  const top = { id: 0, values: new Map() };
  const env = { file, load, imports: new Map(), exports: new Map(), stars: [], top };
  collectBindings(program, env);
  return { ...env, nodes: collectScopedNodes(program, top, /^vitest\.config\./.test(file)) };
}

function allowed(node, env, scope) {
  node = unwrap(node);
  if (node.type === 'Literal') return typeof node.value === 'number' && node.value > 0 && node.value <= 5000;
  if (node.type !== 'Identifier') return false;
  const path = vitestCall([node.name], env, new Set(), scope);
  return path.length === 1 && path[0] === processBudget;
}

function parse(file, source) {
  const result = parseSync(file, source);
  if (result.errors.length) throw new Error(`Cannot inventory deadlines in ${file}: ${JSON.stringify(result.errors)}`);
  return result.program;
}

const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

function loadLocalImport(file, from, modules, read, load) {
  if (!from.startsWith('.')) return undefined;
  const base = localPath(file, from);
  for (const candidate of [base, posix.join(base, 'index')]) {
    for (const extension of extensions) {
      const target = candidate + extension;
      if (modules.has(target)) return modules.get(target);
      const contents = read(target);
      if (contents !== undefined) return load(target, contents);
    }
  }
}

function moduleLoader(read) {
  const modules = new Map();
  function load(file, source) {
    if (!modules.has(file)) {
      const loadImport = (from) => loadLocalImport(file, from, modules, read, load);
      modules.set(file, { ...sourceNames(file, parse(file, source), loadImport), source });
    }
    return modules.get(file);
  }
  return load;
}

/** @param {(file: string) => string | undefined} read */
export function testDeadlineSites(file, source, read = () => undefined) {
  return inspectSites(file, source, moduleLoader(read));
}

function inspectSites(file, source, load) {
  const env = load(file, source);
  const suiteWide = /^vitest\.config\./.test(file);
  const sites = new Map();
  const add = (node, scope, from = env) => sites.set(`${from.file}:${node.start}`, {
    ...(from.file === file ? {} : { file: from.file }),
    line: from.source.slice(0, node.start).split('\n').length,
    expression: from.source.slice(node.start, node.end),
    allowed: !suiteWide && allowed(node, from, scope),
  });
  for (const { node, scope } of env.nodes) {
    if (node.type === 'CallExpression') inDeclaration(node, env, add, scope);
    else inspectOptions(node.value, configKeys, add, env, scope);
  }
  env.nodes.length = 0;
  return [...sites.values()].sort((a, b) => a.line - b.line);
}

const root = fileURLToPath(new URL('../', import.meta.url));
const heldAllowance = JSON.parse(readFileSync(new URL('test-deadline-held-allowance.json', import.meta.url), 'utf8'));

// These opt-in suites wait on real provider responses or the full real embedding evaluation, not stand-ins.
const optInAllowance = {
  'tests/e2e/ai-check-live.test.ts': { '5 * 60_000': 1 },
  'tests/e2e/live-agent.test.ts': { '300000': 1 },
  'tests/e2e/live-issues.test.ts': { '240_000': 1 },
  'tests/e2e/live-split.test.ts': { '300000': 1 },
  'tests/e2e/live.test.ts': { '300000': 1 },
  'tests/backend/searchRelevance/meaningReal.test.ts': { '45 * 60 * 1000': 1 },
};

export function deadlineViolations(slice = 0, slices = 1) {
  const files = globSync(['tests/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}', 'vitest.config.*'], { cwd: root }).sort();
  const sources = new Map(files.map((file) => [file.replaceAll('\\', '/'), readFileSync(join(root, file), 'utf8')]));
  const load = moduleLoader((file) => sources.get(file));
  return [...sources].flatMap(([file, source], index) => {
    if (index % slices !== slice) return [];
    const allowance = new Map(Object.entries(heldAllowance[file] ?? optInAllowance[file] ?? {}));
    return inspectSites(file, source, load).flatMap((site) => {
      if (site.allowed) return [];
      const remaining = allowance.get(site.expression) ?? 0;
      if (!remaining) return [`${site.file ?? file}:${site.line}: ${site.expression}`];
      allowance.set(site.expression, remaining - 1);
      return [];
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const violations = deadlineViolations();
  if (violations.length) {
    console.error(`Explicit test deadlines outside the rules in docs/development.md:\n${violations.join('\n')}`);
    process.exitCode = 1;
  }
}
