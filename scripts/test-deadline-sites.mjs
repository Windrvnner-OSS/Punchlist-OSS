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
const callback = (node) => node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression';

function callPath(node) {
  if (!node) return [];
  if (['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'].includes(node.type)) {
    return callPath(node.expression);
  }
  if (node.type === 'MemberExpression') return [...callPath(node.object), keyName(node.property)];
  if (node.type === 'CallExpression') return callPath(node.callee);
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
  if (reference?.expression) return vitestCall([...callPath(reference.expression), ...tail], env, visited);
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
  const binding = bindingScope(scope, head);
  const key = `${env.file}:local:${binding?.id ?? 0}:${head}`;
  if (seen.has(key)) return [];
  const visited = new Set(seen).add(key);
  if (binding) return vitestCall([...callPath(binding.values.get(head)), ...tail], env, visited, binding);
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
    if (target) inspectExportedOptions(target, reference.name, inspect, seen);
  } else if (reference) {
    inspect(reference.expression ?? { type: 'Identifier', name: reference.name }, env, env.top);
  } else {
    for (const from of env.stars) {
      const target = env.load(from);
      if (target) inspectExportedOptions(target, name, inspect, seen);
    }
  }
}

function inspectNamedOptions(name, env, scope, inspect, seen) {
  const binding = bindingScope(scope, name);
  const key = `${env.file}:options:${binding?.id}:${name}`;
  if (seen.has(key)) return;
  seen.add(key);
  if (binding) {
    inspect(binding.values.get(name), env, binding);
    return;
  }
  const imported = env.imports.get(name);
  if (!imported?.name) return;
  const target = env.load(imported.from);
  if (target) inspectExportedOptions(target, imported.name, inspect, seen);
}

function inspectOptions(node, keys, add, env, scope, seen = new Set()) {
  const inspect = (value, from = env, binding = scope) => inspectOptions(value, keys, add, from, binding, seen);
  if (node?.type === 'Identifier') return inspectNamedOptions(node.name, env, scope, inspect, seen);
  if (node?.type !== 'ObjectExpression') return;
  for (const property of node.properties) {
    if (property.type === 'SpreadElement') inspect(property.argument);
    if (property.type === 'Property' && keys.has(keyName(property.key))) add(property.value, scope, env);
  }
}

function inDeclaration(call, env, add, scope) {
  const [, optionsOrCallback, callbackOrTimeout] = call.arguments;
  const [name, member] = vitestCall(callPath(call.callee), env, new Set(), scope);
  if (name === 'vi' && member === 'setConfig') inspectOptions(call.arguments[0], configKeys, add, env, scope);
  if (hooks.has(name)) {
    if (call.arguments[1]) add(call.arguments[1], scope);
    return;
  }
  if (!tests.has(name)) return;
  inspectOptions(optionsOrCallback, timeoutKey, add, env, scope);
  const hasCallback = optionsOrCallback && (callback(optionsOrCallback)
    || ['Identifier', 'CallExpression', 'MemberExpression'].includes(optionsOrCallback.type));
  if (!hasCallback || !callbackOrTimeout || callback(callbackOrTimeout)) return;
  if (callbackOrTimeout.type === 'ObjectExpression') inspectOptions(callbackOrTimeout, timeoutKey, add, env, scope);
  else add(callbackOrTimeout, scope);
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

function collectScopedNodes(program, top) {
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
      if (node.id) bindPattern(node.id, scope);
      enterFunction(node);
    },
    'FunctionDeclaration:exit': leave,
    VariableDeclarator(node) { bindPattern(node.id, scope, node.init); },
    CallExpression(node) {
      const [first, second] = node.arguments;
      if (second || first?.type === 'ObjectExpression' || first?.type === 'Identifier') nodes.push({ node, scope });
    },
    Property(node) {
      if (keyName(node.key) === 'test') nodes.push({ node, scope });
    },
  }).visit(program);
  return nodes;
}

function sourceNames(file, program, load) {
  const top = { id: 0, values: new Map() };
  const env = { file, load, imports: new Map(), exports: new Map(), stars: [], top };
  collectBindings(program, env);
  return { ...env, nodes: collectScopedNodes(program, top) };
}

function allowed(node, env, scope) {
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
