// Find explicit Vitest budgets in declarations and configuration, not arbitrary numbers in test data.
import { parseSync, Visitor } from 'vite';

const tests = new Set(['it', 'test', 'beforeAll', 'afterAll', 'beforeEach', 'afterEach']);
const configKeys = new Set(['testTimeout', 'hookTimeout']);
const keyName = (node) => node.type === 'Identifier' ? node.name : node.value;
const callback = (node) => node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression';

function rootOf(node) {
  if (node.type === 'MemberExpression') return rootOf(node.object);
  if (node.type === 'CallExpression') return rootOf(node.callee);
  return node.type === 'Identifier' ? node.name : '';
}

function inspectOptions(node, keys, add) {
  if (node.type !== 'ObjectExpression') return;
  for (const property of node.properties) {
    if (property.type === 'Property' && !property.computed && keys.has(keyName(property.key))) add(property.value);
  }
}

function inDeclaration(call, add) {
  if (!tests.has(rootOf(call.callee))) return;
  const run = call.arguments.findIndex(callback);
  if (run === -1) return;
  for (const arg of call.arguments.slice(1, run)) inspectOptions(arg, new Set(['timeout']), add);
  const after = call.arguments[run + 1];
  if (after) add(after);
}

// The existing waitedTestTimeout is for tests that must let a named processTimeout wait report first.
function allowed(node) {
  return (node.type === 'Literal' && typeof node.value === 'number' && node.value <= 5000)
    || (node.type === 'Identifier' && ['processTimeout', 'waitedTestTimeout'].includes(node.name));
}

export function testDeadlineSites(file, source) {
  const result = parseSync(file, source);
  if (result.errors.length) throw new Error(`Cannot inventory deadlines in ${file}: ${JSON.stringify(result.errors)}`);
  const sites = [];
  const add = (node) => sites.push({
    line: source.slice(0, node.start).split('\n').length,
    expression: source.slice(node.start, node.end),
    allowed: allowed(node),
  });
  new Visitor({
    CallExpression(call) {
      inDeclaration(call, add);
      const { callee, arguments: args } = call;
      if (callee.type === 'MemberExpression' && rootOf(callee) === 'vi' && keyName(callee.property) === 'setConfig') {
        if (args[0]) inspectOptions(args[0], configKeys, add);
      }
    },
    Property(property) {
      if (!property.computed && keyName(property.key) === 'test') inspectOptions(property.value, configKeys, add);
    },
  }).visit(result.program);
  return sites.sort((a, b) => a.line - b.line);
}
