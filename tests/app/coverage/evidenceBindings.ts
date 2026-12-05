import { posix } from 'node:path';
import { ts } from '@ts-morph/common';

/** Bind names in the one cited test file without reading its imports or executing the test. */
export function evidenceBindings(tree: ts.SourceFile) {
  const options = { noLib: true, noResolve: true, types: [] };
  const host = {
    ...ts.createCompilerHost(options),
    getSourceFile: (file: string) => file === tree.fileName ? tree : undefined,
    fileExists: (file: string) => file === tree.fileName,
    readFile: () => undefined,
  };
  const checker = ts.createProgram([tree.fileName], options, host).getTypeChecker();

  function constValue(node: ts.Expression | undefined): ts.Expression | undefined {
    if (!node || !ts.isIdentifier(node)) return node;
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (!declaration || !ts.isVariableDeclaration(declaration) || declaration.pos >= node.pos) return;
    if (declaration.parent.flags & ts.NodeFlags.Const) return declaration.initializer;
  }

  function importFrom(node: ts.Expression, name: string): string | undefined {
    if (ts.isIdentifier(node)) {
      const declaration = checker.getSymbolAtLocation(node)?.declarations?.[0];
      if (!declaration || !ts.isImportSpecifier(declaration)) return;
      if ((declaration.propertyName ?? declaration.name).text !== name) return;
      return importedPath(declaration.parent.parent.parent);
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.name.text === name) {
      const declaration = checker.getSymbolAtLocation(node.expression)?.declarations?.[0];
      if (declaration && ts.isNamespaceImport(declaration)) return importedPath(declaration.parent.parent);
    }
  }

  function importedPath(declaration: ts.ImportDeclaration | ts.JSDocImportTag): string | undefined {
    if (!ts.isImportDeclaration(declaration)) return;
    const { moduleSpecifier } = declaration;
    if (!ts.isStringLiteral(moduleSpecifier)) return;
    const path = moduleSpecifier.text;
    return path.startsWith('.') ? posix.join(posix.dirname(tree.fileName), path) : path;
  }

  return { constValue, importFrom };
}
