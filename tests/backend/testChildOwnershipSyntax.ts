// This is the installed in-process TypeScript parser. TypeScript 7's root entry has no parser API.
import { parseSync } from 'rolldown/experimental';

export type Ast = { type: string; start: number; end: number; [field: string]: unknown };
export const isAst = (value: unknown): value is Ast =>
  value !== null && typeof value === 'object' && typeof (value as Ast).type === 'string';
export const at = (node: Ast | undefined, key: string): Ast | undefined => {
  const value = node?.[key];
  return isAst(value) ? value : undefined;
};
export const items = (node: Ast | undefined, key: string): Ast[] => {
  const value = node?.[key];
  return Array.isArray(value) ? value.filter(isAst) : [];
};
export const name = (node?: Ast): string | undefined =>
  typeof node?.name === 'string' ? node.name : typeof node?.value === 'string' ? node.value : undefined;
type Binding = { value?: Ast; known?: string; member?: string; constant?: boolean };

function localNames(pattern: Ast | undefined): Ast[] {
  if (!pattern) return [];
  if (pattern.type === 'Identifier') return [pattern];
  if (pattern.type === 'AssignmentPattern') return localNames(at(pattern, 'left'));
  if (pattern.type === 'RestElement') return localNames(at(pattern, 'argument'));
  if (pattern.type === 'ArrayPattern') return items(pattern, 'elements').flatMap(localNames);
  return items(pattern, 'properties').flatMap((property) => localNames(at(property, 'value') ?? property));
}

const scopeKinds = new Set([
  'Program', 'BlockStatement', 'FunctionExpression', 'ArrowFunctionExpression', 'FunctionDeclaration', 'CatchClause',
]);

export class Syntax {
  readonly nodes: Ast[] = [];
  readonly parents = new Map<Ast, Ast>();
  readonly scopes = new Map<Ast, Map<string, Binding>>();
  readonly errors: readonly unknown[];

  constructor(readonly file: string, readonly source: string) {
    const result = parseSync(file, source);
    this.errors = result.errors;
    if (!isAst(result.program)) return;
    this.collect(result.program);
    for (const node of this.nodes) this.declare(node);
  }

  private collect(node: Ast, parent?: Ast) {
    this.nodes.push(node);
    if (parent) this.parents.set(node, parent);
    if (scopeKinds.has(node.type)) this.scopes.set(node, new Map());
    for (const value of Object.values(node)) {
      if (isAst(value)) this.collect(value, node);
      if (Array.isArray(value)) for (const item of value) if (isAst(item)) this.collect(item, node);
    }
  }

  private declareVariable(node: Ast, scope: Map<string, Binding>) {
    const pattern = at(node, 'id');
    const value = at(node, 'init');
    const constant = this.parents.get(node)?.kind === 'const';
    if (pattern?.type === 'ObjectPattern') {
      for (const property of items(pattern, 'properties')) {
        for (const local of localNames(at(property, 'value'))) {
          scope.set(name(local)!, { value, member: name(at(property, 'key')), constant });
        }
      }
    } else {
      for (const local of localNames(pattern)) scope.set(name(local)!, { value, constant });
    }
  }

  private declareImport(node: Ast, scope: Map<string, Binding>) {
    const module = name(at(node, 'source'));
    for (const spec of items(node, 'specifiers')) {
      const member = name(at(spec, 'imported'));
      scope.set(name(at(spec, 'local'))!, { known: member ? `${module}#${member}` : module });
    }
  }

  private declare(node: Ast) {
    const parent = this.parents.get(node);
    const scope = this.scope(node);
    if (!scope) return;
    if (node.type === 'VariableDeclarator') this.declareVariable(node, scope);
    if (node.type === 'ImportDeclaration') this.declareImport(node, scope);
    if (node.type === 'AssignmentExpression') this.assign(node);
    for (const parameter of items(node, 'params').concat(at(node, 'param') ?? [])) {
      for (const local of localNames(parameter)) scope?.set(name(local)!, {});
    }
    if (node.type === 'FunctionDeclaration' && parent) {
      const local = name(at(node, 'id'));
      if (local) this.scope(parent)?.set(local, {});
    }
  }

  private assign(node: Ast) {
    const local = at(node, 'left');
    if (local?.type !== 'Identifier') return;
    const binding = this.binding(local);
    if (binding && !binding.constant && !binding.value) binding.value = at(node, 'right');
  }

  private scope(node: Ast | undefined): Map<string, Binding> | undefined {
    if (!node) return undefined;
    return this.scopes.get(node) ?? this.scope(this.parents.get(node));
  }

  binding(node: Ast): Binding | undefined {
    const key = name(node);
    for (let scope: Ast | undefined = node; key && scope; scope = this.parents.get(scope)) {
      const value = this.scopes.get(scope)?.get(key);
      if (value) return value;
    }
  }

  text(node: Ast) {
    return this.source.slice(node.start, node.end);
  }

  ancestor(node: Ast, kinds: string[]) {
    for (let parent = this.parents.get(node); parent; parent = this.parents.get(parent)) {
      if (kinds.includes(parent.type)) return parent;
    }
  }
}
