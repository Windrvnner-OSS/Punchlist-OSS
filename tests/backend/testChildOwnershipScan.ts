import path from 'node:path';
import { isBuiltin } from 'node:module';
import { allowsChildConstruct } from './testChildOwnershipExceptions';
import {
  base, boundedSyncCall, literals, loaderTargets, pathOnly, propertyName, target,
} from './testChildOwnershipBindings';
import { type Ast, at, items, name, Syntax, unwrap, wrappedValue } from './testChildOwnershipSyntax';

const syncCall = /^child_process#(?:execFileSync|spawnSync)$/;
const rawCall = /^child_process#(?:exec|execFile|spawn|fork)$/;
const productionCall = /^production child_process#(?:exec|execFile|spawn|fork)$/;
const banned = /^(?:cross-spawn|execa|tinyexec)(?:\/|$)/;
const officeModule = /(?:^|\/)officeProcess(?:\.[cm]?[jt]s)?$/;
const ladderModule = /(?:^|\/)processChildLadder$/;
const workSeam = /^withProcessWork(?:Clock|Limit)ForTest$/;
const restrictedMembers = new Set([
  'process#binding', 'process#mainModule', 'globalThis#require',
  'module#_load', 'module#prototype#require', 'module#Module#_load', 'module#Module#prototype#require',
]);
const referenceNodes = new Set(['Identifier', 'MemberExpression', 'CallExpression', 'ImportExpression']);
const fixtureOperation =
  /\b(?:require|import|export|createRequire|getBuiltinModule|binding|mainModule|_load|killTree|kill)\b/;
const moduleNodes = ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'];

function bindings(node: Ast) {
  return items(node, 'specifiers').map((spec) => {
    const imported = name(at(spec, 'imported'));
    const local = name(at(spec, 'local'));
    return imported && local && imported !== local ? `${imported} as ${local}` : imported ?? local ?? '*';
  }).sort().join(',') || '*';
}

function enclosingBinding(syntax: Syntax, node: Ast) {
  const declaration = syntax.ancestor(node, ['VariableDeclarator', 'AssignmentExpression', 'ReturnStatement']);
  const id = at(declaration, 'id') ?? at(declaration, 'left');
  return id ? syntax.text(id) : declaration?.type === 'ReturnStatement' ? 'return' : '<unbound>';
}

// A real launch inside a transport mock must register the exact handle before any other work.
function registersOriginal(syntax: Syntax, launch: Ast) {
  const declaration = syntax.parents.get(launch);
  if (declaration?.type !== 'VariableDeclarator' || at(declaration, 'init') !== launch) return false;
  const statement = syntax.parents.get(declaration);
  const id = at(declaration, 'id');
  if (!statement || id?.type !== 'Identifier' || items(statement, 'declarations').length !== 1) return false;
  const body = items(syntax.parents.get(statement), 'body');
  const index = body.indexOf(statement);
  if (index < 0) return false;
  const next = at(body[index + 1], 'expression');
  if (next?.type !== 'CallExpression') return false;
  const registration = target(syntax, at(next, 'callee'));
  const [handle] = items(next, 'arguments');
  return pathToOwner(syntax.file, registration) && handle?.type === 'Identifier' &&
    name(handle) === name(id) && syntax.binding(handle) === syntax.binding(id);
}

function pathToOwner(file: string, registration?: string) {
  if (!registration?.endsWith('#reapAtTestEnd')) return false;
  const [module] = registration.split('#');
  return path.posix.join(path.posix.dirname(file), module) === 'tests/processChild';
}

class Scanner {
  readonly found: string[] = [];

  constructor(
    private file: string,
    private syntax: Syntax,
    private used: Map<string, number>,
    private fixture?: string,
  ) {}

  private claim(construct: string, binding: string) {
    const site = this.fixture === undefined ? binding : `fixture ${this.fixture}: ${binding}`;
    const key = `${construct}: ${site}`;
    const count = (this.used.get(key) ?? 0) + 1;
    this.used.set(key, count);
    if (!allowsChildConstruct(this.file, key, count)) this.found.push(key);
  }

  private callBinding(node: Ast, callee: Ast) {
    const firstArg = items(node, 'arguments')[0];
    const command = firstArg ? this.syntax.text(firstArg) : '';
    return `${this.syntax.text(callee)}(${command}): ${enclosingBinding(this.syntax, node)}`;
  }

  private nonliteral(node: Ast, loader: string, source?: Ast) {
    const binding = enclosingBinding(this.syntax, node);
    if (source && ['require', 'import'].includes(loader) && pathOnly(this.syntax, source)) {
      this.claim(`non-literal ${loader}`, `${binding}: ${this.syntax.text(source)}`);
    } else {
      this.found.push(`unproven ${loader}: ${binding}`);
    }
  }

  private loaded(node: Ast, loader: string, source?: Ast) {
    const module = literals(source);
    if (module === undefined) return this.nonliteral(node, loader, source);
    const specifier = base(module);
    if (banned.test(specifier) || (loader === 'createRequire loader' && isBuiltin(module)) ||
        loader === 'process#getBuiltinModule') {
      this.found.push(`forbidden ${loader}: ${module}`);
    } else if (specifier === 'child_process' || officeModule.test(specifier)) {
      const kind = specifier === 'child_process' ? loader : 'office process load';
      const binding = enclosingBinding(this.syntax, node);
      this.claim(kind, this.fixture === undefined ? binding : `${binding} from ${module}`);
    } else if (ladderModule.test(specifier)) {
      this.found.push(`unapproved loader for the child clock seam: ${loader}`);
    }
  }

  private staticModule(node: Ast) {
    const module = name(at(node, 'source'));
    if (!module) return;
    const specifier = base(module);
    const binding = bindings(node);
    if (banned.test(specifier)) this.found.push(`banned module: ${module}`);
    if (specifier === 'child_process') this.claim(node.type === 'ImportDeclaration' ? 'import' : 'export', binding);
    if (officeModule.test(specifier) && this.importsRestricted(node, (member) => member === 'killTree')) {
      this.claim('killTree import', binding);
    }
    if (ladderModule.test(specifier) && this.importsRestricted(node, (member) => workSeam.test(member))) {
      this.claim('work seam import', binding);
    }
  }

  private importsRestricted(node: Ast, restricted: (member: string) => boolean) {
    return node.type === 'ExportAllDeclaration' || items(node, 'specifiers').some((spec) => {
      const member = name(at(spec, 'imported') ?? at(spec, 'local'));
      return spec.type === 'ImportNamespaceSpecifier' || !!member && restricted(member);
    });
  }

  private launchCall(node: Ast, callee: Ast, called: string) {
    const key = this.callBinding(node, callee);
    if (productionCall.test(called)) {
      this.claim('production launch', key);
      if (!registersOriginal(this.syntax, node)) this.found.push(`unowned production launch: ${key}`);
    } else if (rawCall.test(called)) {
      this.claim('raw call', key);
    } else if (syncCall.test(called)) {
      this.claim('sync call', key);
      // The owner's calculated timeout is checked before launch and matched again at the native sink.
      const boundedOwner = !this.fixture && this.file === 'tests/processChild.ts' && key === 'spawnSync(file): return';
      if (!boundedOwner && !boundedSyncCall(this.syntax, node)) this.found.push(`unbounded sync call: ${key}`);
    }
  }

  private mockCall(callee: Ast, args: Ast[]) {
    const binding = target(this.syntax, callee)?.replace(/^vitest#/, '');
    if (!/^vi(?:test)?#(?:mock|doMock|importActual|importMock)$/.test(binding ?? '')) return;
    const module = literals(args[0]);
    if (!module) return;
    if (banned.test(base(module))) this.found.push(`forbidden mock: ${module}`);
    else if (base(module) === 'child_process') this.claim('mock', binding!.split('#')[1]);
  }

  private call(node: Ast) {
    const callee = at(node, 'callee')!;
    const called = target(this.syntax, callee) ?? '';
    const args = items(node, 'arguments');
    if (loaderTargets.has(called)) {
      this.loaded(node, called, args[0]);
    } else if (called === 'process#kill') {
      this.claim('PID signal', this.syntax.text(node));
    } else if (isKillTree(callee, called)) {
      this.claim('killTree call', this.syntax.text(node));
    } else {
      this.launchCall(node, callee, called);
    }
    this.mockCall(callee, args);
  }

  private namespaceAccess(node: Ast) {
    const object = target(this.syntax, at(node, 'object'));
    if (object !== 'child_process' && object !== 'process') return;
    const property = propertyName(this.syntax, node, 'property');
    if (!property) {
      const line = this.syntax.source.slice(0, node.start).split('\n').length;
      this.found.push(`unresolved ${object} member at ${line}`);
      return;
    }
    if (!syncCall.test(`${object}#${property}`) && !rawCall.test(`${object}#${property}`)) return;
    const parent = this.syntax.parents.get(node);
    if (parent?.type === 'CallExpression' && at(parent, 'callee') === node) return;
    this.claim('bound access', `${enclosingBinding(this.syntax, node)}: ${this.syntax.text(node)}`);
  }

  private inspectReference(node: Ast) {
    const parent = this.syntax.parents.get(node);
    if (parent?.type === 'MemberExpression' && !parent.computed && at(parent, 'property') === node) return;
    if (parent && at(parent, 'label') === node) return;
    if (parent && wrappedValue(parent) === node) return;
    const resolved = target(this.syntax, node);
    if (!resolved) return;
    if (resolved === 'process#binding' && this.file === 'tests/processChildGuardSinks.cjs' &&
      parent?.type === 'CallExpression' && at(parent, 'callee') === node) {
      this.claim('native binding', this.syntax.text(parent));
    } else if (restrictedMembers.has(resolved)) {
      this.found.push(`forbidden reference: ${this.syntax.text(node)}`);
    } else if (loaderTargets.has(resolved)) {
      this.loaderReference(node, parent);
    }
  }

  /** A known loader must be the direct callee, where its specifier is checked. */
  private loaderReference(node: Ast, parent?: Ast) {
    if (parent?.type === 'CallExpression' && at(parent, 'callee') === node) return;
    // The resolver follows simple local aliases, so check the alias where it is used.
    if (parent?.type === 'VariableDeclarator' && at(parent, 'id')?.type === 'Identifier') return;
    this.found.push(`unproven loader reference: ${this.syntax.text(node)}`);
  }

  private inspect(node: Ast) {
    if (referenceNodes.has(node.type) || wrappedValue(node)) this.inspectReference(node);
    switch (node.type) {
      case 'ImportExpression':
        this.loaded(node, 'import', at(node, 'source'));
        break;
      case 'TSImportType':
        this.loaded(node, 'type import', at(node, 'source'));
        break;
      case 'CallExpression':
        this.call(node);
        break;
      case 'MemberExpression':
        this.namespaceAccess(node);
        break;
      case 'TSImportEqualsDeclaration': {
        const expression = at(at(node, 'moduleReference'), 'expression');
        if (expression) this.loaded(node, 'require', expression);
        break;
      }
      default:
        if (moduleNodes.includes(node.type)) this.staticModule(node);
    }
  }

  scan() {
    for (const node of this.syntax.nodes) this.inspect(node);
    return this.found;
  }

}

function isKillTree(callee: Ast, called: string) {
  callee = unwrap(callee)!;
  return name(callee) === 'killTree' || name(at(callee, 'property')) === 'killTree' ||
    called.endsWith('#killTree') && officeModule.test(called.slice(0, -9));
}

function fixtureText(node: Ast) {
  if (node.type === 'Literal') return literals(node);
  if (node.type === 'TemplateLiteral') return items(node, 'quasis').map((part) =>
    (part.value as { raw: string }).raw).join('__fixture_value__');
}

// Only a directly named script or an arrow that returns it can claim fixture exceptions.
function fixtureBinding(syntax: Syntax, node: Ast) {
  const parent = syntax.parents.get(node);
  const value = parent?.type === 'ArrowFunctionExpression' && at(parent, 'body') === node ? parent : node;
  const declaration = syntax.parents.get(value);
  const id = at(declaration, 'id');
  return declaration?.type === 'VariableDeclarator' && at(declaration, 'init') === value &&
    id?.type === 'Identifier' ? name(id) : undefined;
}

export function scanChildOwnership(file: string, source: string): string[] {
  const syntax = new Syntax(file, source);
  const used = new Map<string, number>();
  const found = new Scanner(file, syntax, used).scan();
  if (syntax.errors.length) found.push('test source did not parse');
  if (file === 'tests/backend/testChildOwnership.test.ts') return found;
  for (const node of syntax.nodes) {
    const text = fixtureText(node);
    // Only inspect strings that can contain executable loader, launch or PID signal syntax.
    if (!text || !fixtureOperation.test(text)) continue;
    // A standalone name or Node preload flag has no script operation to inspect.
    if (text === source || /^(?:\w+|--require)$/.test(text.trim())) continue;
    const fixture = fixtureBinding(syntax, node) ?? '<unbound>';
    found.push(...new Scanner(file, new Syntax('fixture.ts', text), used, fixture).scan());
  }
  return found;
}
