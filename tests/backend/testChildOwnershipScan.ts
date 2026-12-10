import { isBuiltin } from 'node:module';
import { allowsChildConstruct } from './testChildOwnershipExceptions';
import { base, boundedSyncCall, literals, pathOnly, target } from './testChildOwnershipBindings';
import { type Ast, at, items, name, Syntax } from './testChildOwnershipSyntax';

const syncCall = /^child_process#(?:execFileSync|spawnSync)$/;
const rawCall = /^child_process#(?:exec|execFile|spawn|fork)$/;
const banned = /^(?:execa|tinyexec)(?:\/|$)/;
const officeModule = /(?:^|\/)officeProcess(?:\.[cm]?[jt]s)?$/;
const ladderModule = /(?:^|\/)processChildLadder$/;
const workSeam = /^withProcessWork(?:Clock|Limit)ForTest$/;
const moduleNodes = ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'];
const loaders = ['require', 'module#require', 'createRequire loader', 'process#getBuiltinModule'];

function bindings(node: Ast) {
  return items(node, 'specifiers').map((spec) => {
    const imported = name(at(spec, 'imported'));
    const local = name(at(spec, 'local'));
    return imported && local && imported !== local ? `${imported} as ${local}` : imported ?? local ?? '*';
  }).sort().join(',') || '*';
}

function loadBinding(syntax: Syntax, node: Ast) {
  const declaration = syntax.ancestor(node, ['VariableDeclarator', 'AssignmentExpression', 'ReturnStatement']);
  const id = at(declaration, 'id') ?? at(declaration, 'left');
  return id ? syntax.text(id) : declaration?.type === 'ReturnStatement' ? 'return' : '<unbound>';
}

class Scanner {
  readonly found: string[] = [];
  private used = new Map<string, number>();

  constructor(private file: string, private syntax: Syntax, private fixture = '') {}

  private claim(construct: string, binding: string) {
    const key = `${construct}:${binding}`;
    const count = (this.used.get(key) ?? 0) + 1;
    this.used.set(key, count);
    const exact = count === 1 ? binding : `${binding} #${count}`;
    if (!allowsChildConstruct(this.file, construct, exact)) this.found.push(`${construct}: ${exact}`);
  }

  private location(node: Ast) {
    return this.syntax.source.slice(0, node.start).split('\n').length;
  }

  private site(node: Ast) {
    return `${this.fixture}${this.syntax.text(node)} at ${this.location(node)}`;
  }

  private nonliteral(node: Ast, loader: string, source?: Ast) {
    const binding = `${loadBinding(this.syntax, node)} at ${this.location(node)}`;
    if (['require', 'import'].includes(loader) && pathOnly(this.syntax, source)) {
      this.claim(`non-literal ${loader}`, binding);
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
      this.claim(kind, `${this.fixture}${loadBinding(this.syntax, node)}`);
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
    const key = `${this.fixture}${this.syntax.text(callee)} at ${this.location(node)}`;
    if (rawCall.test(called)) {
      this.claim('raw call', key);
    } else if (syncCall.test(called)) {
      this.claim('sync call', key);
      if (!boundedSyncCall(this.syntax, node)) this.found.push(`unbounded sync call: ${key}`);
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
    if (loaders.includes(called)) {
      this.loaded(node, called, args[0]);
    } else if (called === 'process#kill') {
      this.claim('PID signal', this.site(node));
    } else if (isKillTree(callee, called)) {
      this.claim('killTree call', `${this.syntax.text(callee)} at ${this.location(node)}`);
    } else {
      this.launchCall(node, callee, called);
    }
    this.mockCall(callee, args);
  }

  private namespaceAccess(node: Ast) {
    const object = target(this.syntax, at(node, 'object'));
    if (object !== 'child_process' && object !== 'process') return;
    const property = node.computed ? literals(at(node, 'property')) : name(at(node, 'property'));
    if (!property) {
      this.found.push(`unresolved ${object} member at ${this.location(node)}`);
      return;
    }
    if (!syncCall.test(`${object}#${property}`) && !rawCall.test(`${object}#${property}`)) return;
    const parent = this.syntax.parents.get(node);
    if (parent?.type === 'CallExpression' && at(parent, 'callee') === node) return;
    this.claim('bound access', this.site(node));
  }

  private inspect(node: Ast) {
    switch (node.type) {
      case 'ImportExpression': this.loaded(node, 'import', at(node, 'source')); break;
      case 'TSImportType': this.loaded(node, 'type import', at(node, 'source')); break;
      case 'CallExpression': this.call(node); break;
      case 'MemberExpression': this.namespaceAccess(node); break;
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
  return name(callee) === 'killTree' || name(at(callee, 'property')) === 'killTree' ||
    called.endsWith('#killTree') && officeModule.test(called.slice(0, -9));
}

function fixtureText(node: Ast) {
  if (node.type === 'Literal') return literals(node);
  if (node.type === 'TemplateLiteral') return items(node, 'quasis').map((part) =>
    (part.value as { raw: string }).raw).join('__fixture_value__');
}

export function scanChildOwnership(file: string, source: string): string[] {
  const syntax = new Syntax(file, source);
  const found = new Scanner(file, syntax).scan();
  if (syntax.errors.length) found.push('test source did not parse');
  if (file === 'tests/backend/testChildOwnership.test.ts') return found;
  for (const node of syntax.nodes) {
    const text = fixtureText(node);
    // Only inspect strings that can contain executable loader, launch or PID signal syntax.
    if (!text || !/\b(?:require|import|export|createRequire|getBuiltinModule|killTree|kill)\b/.test(text)) continue;
    if (text === source) continue;
    const fixture = `fixture at ${source.slice(0, node.start).split('\n').length}: `;
    found.push(...new Scanner(file, new Syntax('fixture.ts', text), fixture).scan());
  }
  return found;
}
