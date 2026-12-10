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
const callback = (node) => node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression';

function callPath(node) {
  if (node.type === 'MemberExpression') return [...callPath(node.object), keyName(node.property)];
  if (node.type === 'CallExpression') return callPath(node.callee);
  return node.type === 'Identifier' ? [node.name] : [];
}

function vitestCall(node, env) {
  const [root, member, next] = callPath(node);
  if (env.namespaces.has(root)) return [member, next];
  return [env.aliases.get(root) ?? root, member];
}

function inspectOptions(node, keys, add, env, seen = new Set()) {
  if (node?.type === 'Identifier' && !seen.has(node.name)) {
    seen.add(node.name);
    for (const init of env.values.get(node.name) ?? []) inspectOptions(init, keys, add, env, seen);
  }
  if (node?.type !== 'ObjectExpression') return;
  for (const property of node.properties) {
    if (property.type === 'SpreadElement') inspectOptions(property.argument, keys, add, env, seen);
    if (property.type === 'Property' && keys.has(keyName(property.key))) add(property.value);
  }
}

function inDeclaration(call, env, add) {
  const [name, member] = vitestCall(call.callee, env);
  if (name === 'vi' && member === 'setConfig') inspectOptions(call.arguments[0], configKeys, add, env);
  if (hooks.has(name)) {
    if (call.arguments[1]) add(call.arguments[1]);
    return;
  }
  if (!tests.has(name)) return;
  const [, optionsOrCallback, callbackOrTimeout] = call.arguments;
  inspectOptions(optionsOrCallback, timeoutKey, add, env);
  const hasCallback = optionsOrCallback && (callback(optionsOrCallback)
    || ['Identifier', 'CallExpression', 'MemberExpression'].includes(optionsOrCallback.type));
  if (!hasCallback || !callbackOrTimeout || callback(callbackOrTimeout)) return;
  if (callbackOrTimeout.type === 'ObjectExpression') inspectOptions(callbackOrTimeout, timeoutKey, add, env);
  else add(callbackOrTimeout);
}

const deadlineSources = new Set(['tests/deadlines', 'tests/host/hostLifecycleHarness', 'tests/backend/waits']);
const deadlineNames = new Set(['processTimeout', 'waitedTestTimeout']);

function sourceNames(file, program) {
  const directory = posix.dirname(file);
  const aliases = new Map();
  const namespaces = new Set();
  const budgets = new Set();
  const values = new Map();
  for (const statement of program.body) {
    if (statement.type !== 'ImportDeclaration') continue;
    const from = statement.source.value;
    for (const specifier of statement.specifiers) {
      if (from === 'vitest' && specifier.type === 'ImportNamespaceSpecifier') namespaces.add(specifier.local.name);
      if (specifier.type !== 'ImportSpecifier') continue;
      const imported = keyName(specifier.imported);
      if (from === 'vitest') aliases.set(specifier.local.name, imported);
      if (from.startsWith('.') && deadlineNames.has(imported) && deadlineSources.has(posix.join(directory, from))) {
        budgets.add(specifier.local.name);
      }
    }
  }
  new Visitor({
    VariableDeclarator({ id, init }) {
      if (id.type !== 'Identifier' || !init) return;
      const current = values.get(id.name) ?? [];
      current.push(init);
      values.set(id.name, current);
    },
  }).visit(program);
  return { aliases, namespaces, budgets, values };
}

function allowed(node, env) {
  return (node.type === 'Literal' && typeof node.value === 'number' && node.value > 0 && node.value <= 5000)
    || (node.type === 'Identifier' && env.budgets.has(node.name) && !env.values.has(node.name));
}

export function testDeadlineSites(file, source) {
  const result = parseSync(file, source);
  if (result.errors.length) throw new Error(`Cannot inventory deadlines in ${file}: ${JSON.stringify(result.errors)}`);
  const env = sourceNames(file, result.program);
  const suiteWide = /^vitest\.config\./.test(file);
  const sites = new Map();
  const add = (node) => sites.set(node.start, {
    line: source.slice(0, node.start).split('\n').length,
    expression: source.slice(node.start, node.end),
    allowed: !suiteWide && allowed(node, env),
  });
  new Visitor({
    CallExpression(call) { inDeclaration(call, env, add); },
    Property(property) {
      if (keyName(property.key) === 'test') inspectOptions(property.value, configKeys, add, env);
    },
  }).visit(result.program);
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

export function deadlineViolations(partition) {
  const files = globSync(['tests/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}', 'vitest.config.*'], { cwd: root }).sort();
  return files.flatMap((nativePath) => {
    const file = nativePath.replaceAll('\\', '/');
    const area = /^tests\/(app|backend)\//.exec(file)?.[1] ?? 'other';
    if (partition && partition !== area) return [];
    const allowance = new Map(Object.entries(heldAllowance[file] ?? optInAllowance[file] ?? {}));
    return testDeadlineSites(file, readFileSync(join(root, nativePath), 'utf8')).flatMap((site) => {
      if (site.allowed) return [];
      const remaining = allowance.get(site.expression) ?? 0;
      if (!remaining) return [`${file}:${site.line}: ${site.expression}`];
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
