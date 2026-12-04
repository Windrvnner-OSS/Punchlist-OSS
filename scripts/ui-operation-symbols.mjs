import path from 'node:path';
import { getLibFiles, ts } from '@ts-morph/common';
import { trustedShellReference } from './ui-operation-shell.mjs';

const screen = /^src\/(?:ui\/|shell\/(?:bridge|common|desktop|main|windowRuntime)\.)/;
const member = (node) => node.name && (ts.isClassLike(node.parent) || ts.isInterfaceDeclaration(node.parent));
const portTypes = new Set([
  'Services', 'AiService', 'DocumentService', 'Repository', 'ConversationStore', 'FileSystem', 'QaLogFiles',
  'KeptImports', 'LocalStore', 'SpreadsheetCodec', 'SharedPlace', 'AiSignIn', 'Session', 'Clock', 'Ids',
]);

function relative(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function sourceSymbol(root, declaration) {
  const source = declaration.getSourceFile();
  const name = declaration.name?.getText(source);
  if (ts.isConstructorDeclaration(declaration)) {
    return `${relative(root, source.fileName)}#${declaration.parent.name?.getText(source)}.constructor`;
  }
  if (name === 'run' && ts.isTypeLiteralNode(declaration.parent)
    && declaration.parent.parent.name?.getText(source) === 'action'
    && declaration.parent.parent.parent.name?.getText(source) === 'Toast') {
    return 'src/app/state.ts#Toast.action.run';
  }
  return `${relative(root, source.fileName)}#${member(declaration)
    ? `${declaration.parent.name?.getText(source)}.${name}` : name ?? ts.SyntaxKind[declaration.kind]}`;
}

function scanProgram(root, files) {
  const config = ts.findConfigFile(root, ts.sys.fileExists);
  const read = config && ts.readConfigFile(config, ts.sys.readFile);
  const options = read
    ? ts.parseJsonConfigFileContent(read.config, ts.sys, root).options
    : { target: ts.ScriptTarget.ES2022, strict: true, types: [] };
  const host = ts.createCompilerHost(options);
  const libraries = new Map(getLibFiles().map(({ fileName, text }) => [fileName, text]));
  const directory = path.dirname(host.getDefaultLibFileName(options));
  const library = (name) => path.dirname(name) === directory && libraries.get(path.basename(name));
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.readFile = (name) => library(name) || readFile(name);
  host.fileExists = (name) => !!library(name) || fileExists(name);
  return ts.createProgram(files.map((file) => path.resolve(root, file)), options, host);
}

function declarationReference(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name;
  if (ts.isElementAccessExpression(node)) return node.argumentExpression;
  if (ts.isBindingElement(node)) return node.propertyName ?? node.name;
  if (!ts.isIdentifier(node) || ts.isPropertyAccessExpression(node.parent)) return;
  if (node.parent.name === node && !ts.isShorthandPropertyAssignment(node.parent)) return;
  if (ts.isJsxOpeningElement(node.parent) || ts.isJsxSelfClosingElement(node.parent)) return;
  if (ts.isImportSpecifier(node.parent) || ts.isExportSpecifier(node.parent) || ts.isTypeReferenceNode(node.parent)) {
    return;
  }
  return node;
}

function referenceSymbol(checker, node, reference) {
  if (ts.isBindingElement(node)) {
    const pattern = node.parent;
    const sourceType = checker.getTypeAtLocation(pattern);
    return sourceType.getProperty(reference.getText());
  }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(reference)) {
    return checker.getTypeAtLocation(node.expression).getProperty(reference.text);
  }
  if (ts.isShorthandPropertyAssignment(reference.parent)) {
    return checker.getShorthandAssignmentValueSymbol(reference.parent);
  }
  return checker.getSymbolAtLocation(reference);
}

function capabilityType(checker, type) {
  if (type.getSymbol()?.name === 'Store' || type.getSymbol()?.name === 'Services') return true;
  if (type.isUnionOrIntersection()) return type.types.some((part) => capabilityType(checker, part));
  if (type.flags & ts.TypeFlags.TypeParameter) {
    const constraint = checker.getBaseConstraintOfType(type);
    return !!constraint && capabilityType(checker, constraint);
  }
  return false;
}

function forbiddenCast(checker, node) {
  if (!ts.isAsExpression(node) && !ts.isTypeAssertionExpression(node)) return;
  const target = checker.getTypeAtLocation(node.type);
  const source = checker.getTypeAtLocation(node.expression);
  if (capabilityType(checker, source) || capabilityType(checker, target) || target.flags & ts.TypeFlags.Any) {
    return 'unchecked cast';
  }
}

function isScreenSource(sourceFile) {
  const source = sourceFile.fileName.replaceAll('\\', '/');
  const src = source.lastIndexOf('/src/');
  return screen.test(src < 0 ? source : source.slice(src + 1));
}

// #1739: A screen declaring its own operation-shaped receiver cannot bypass the catalog.
function structuralCapability(checker, node, capabilityNames) {
  if (!isScreenSource(node.getSourceFile())) return false;
  const reference = ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression;
  if (!ts.isIdentifier(reference) && !ts.isStringLiteralLike(reference)) return false;
  if (!capabilityNames.has(reference.text)) return false;
  const property = checker.getTypeAtLocation(node.expression).getProperty(reference.text);
  return property?.declarations?.some((declaration) =>
    (ts.isTypeLiteralNode(declaration.parent) || ts.isInterfaceDeclaration(declaration.parent))
    && (ts.isMethodSignature(declaration) || (declaration.type && ts.isFunctionTypeNode(declaration.type)))
    && isScreenSource(declaration.getSourceFile()));
}

function forbiddenReference(checker, node, capabilityNames) {
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return;
  const type = checker.getTypeAtLocation(node.expression);
  if (type.flags & ts.TypeFlags.Any) return 'unresolved capability access';
  if (ts.isElementAccessExpression(node) && !ts.isStringLiteralLike(node.argumentExpression)
    && capabilityType(checker, type)) return 'computed capability';
  if (!capabilityType(checker, type) && structuralCapability(checker, node, capabilityNames)) {
    return 'structural capability';
  }
}

// #1739: The standard reflective APIs can recover a worker without a property expression on Store.
function reflectiveAccess(checker, node) {
  if (!ts.isCallExpression(node)) return false;
  if (!node.arguments.some((arg) => capabilityType(checker, checker.getTypeAtLocation(arg)))) {
    return false;
  }
  const owner = checker.getSymbolAtLocation(node.expression.expression ?? node.expression);
  if (owner?.declarations?.some((declaration) => declaration.getSourceFile().isDeclarationFile)
    && ['Reflect', 'Object'].includes(owner.name)) return true;
  const declaration = checker.getResolvedSignature(node)?.declaration;
  if (!declaration?.getSourceFile().isDeclarationFile) return false;
  const parent = declaration.parent;
  return parent.name?.text === 'ObjectConstructor'
    || (ts.isModuleBlock(parent) && parent.parent.name.text === 'Reflect');
}

function forbiddenAccess(checker, node, capabilityNames) {
  if ((ts.isCallExpression(node) || ts.isNewExpression(node))
    && checker.getTypeAtLocation(node.expression).flags & ts.TypeFlags.Any) return 'unresolved call';
  if (reflectiveAccess(checker, node)) return 'reflective capability';
  return forbiddenCast(checker, node) ?? forbiddenReference(checker, node, capabilityNames);
}

function operationRoot(symbol) {
  if (symbol.startsWith('src/app/store.ts#Store.')) return true;
  if (symbol.startsWith('src/app/command.ts#Command.')) {
    return ['.prepare', '.plan', '.targets'].some((suffix) => symbol.endsWith(suffix));
  }
  if (symbol.startsWith('src/app/action.ts#Action.')) return symbol.endsWith('.run') || symbol.endsWith('.runParsed');
  if (symbol.startsWith('src/ports/')) {
    const [owner, name] = symbol.split('#')[1].split('.');
    return !!name && portTypes.has(owner);
  }
  return symbol === 'src/app/state.ts#Toast.action.run';
}

// #1739: These are the exact app symbols that read projected state or enter the validated session.
export const displaySymbols = new Map([
  ['src/app/store.ts#Store.get', 1384],
  ['src/app/store.ts#Store.state', 1384],
  ['src/app/store.ts#Store.subscribe', 1384],
  ['src/app/store.ts#Store.ui', 1384],
  ['src/app/store.ts#Store.readOnly', 1384],
  ['src/app/store.ts#Store.now', 1384],
  ['src/app/store.ts#Store.hideToast', 1384],
  ['src/app/store.ts#Store.holdToasts', 1384],
  ['src/app/store.ts#Store.releaseToasts', 1384],
  ['src/app/store.ts#Store.toast', 1384],
  ['src/app/windowCatalog.ts#windowCatalog', 1619],
  ['src/app/windowCatalog.ts#windowSetupForms', 1619],
  ['src/app/dispatchCatalog.ts#dispatch', 1619],
  ['src/app/windowLifecycle.ts#dispatchWindowClose', 1619],
  ['src/app/actionConfirmation.ts#confirm', 1619],
]);


function declarationDependencies(declaration, forbidden, declarations) {
  const targets = new Set();
  const unresolved = new Set();
  const visit = (node) => {
    const problem = forbidden(node);
    if (problem) unresolved.add(problem);
    for (const dependency of declarations(node)) targets.add(dependency);
    ts.forEachChild(node, visit);
  };
  const body = declaration.body ?? declaration.initializer;
  if (body) visit(body);
  if (ts.isBindingElement(declaration)) {
    for (const property of declarations(declaration)) targets.add(property);
  }
  return { targets, unresolved };
}

// #1739: The validated catalog admits operations. Presentation methods are checked through their bodies.
const catalogBoundaries = new Set([...displaySymbols].filter(([, issue]) => issue === 1619)
  .map(([symbol]) => symbol));

// #1739: These private Store members implement projected state, clocks and toast presentation.
const presentationInternals = new Set([
  'armToast', 'deferPeerRender', 'fieldWaits', 'fieldWrote', 'forgetMoved', 'lifetime', 'listeners',
  'noticeIntents', 'peerRender', 'revOf', 'set', 'stopToastTimer', 'time',
  'toastSeq', 'toastTimers', 'toastsHeld', 'TOAST_MS',
].map((member) => `src/app/store.ts#Store.${member}`));

function isPresentationInternal(symbol, path) {
  return presentationInternals.has(symbol)
    || (symbol === 'src/app/store.ts#Store.after' && path.at(-1) === 'src/app/store.ts#Store.armToast');
}

// Setup availability is projected as two booleans. Form operations still enter the setup catalog.
const setupProjection = new Set(['src/app/capabilities.ts#signin', 'src/app/capabilities.ts#place']);

function followDependencies(root, first, dependencies) {
  const seen = new Set();
  const queue = [{ node: first, path: [] }];
  const roots = new Map();
  const report = (symbol, chain) => {
    if (!roots.has(symbol)) roots.set(symbol, chain.join(' -> '));
  };
  for (const { node, path } of queue) {
    if (seen.has(node)) continue;
    seen.add(node);
    const symbol = sourceSymbol(root, node);
    if (!symbol.startsWith('src/') || catalogBoundaries.has(symbol) || setupProjection.has(symbol)) continue;
    const next = [...path, symbol];
    if (!displaySymbols.has(symbol) && !isPresentationInternal(symbol, path) && operationRoot(symbol)) {
      report(symbol, next);
      continue;
    }
    const { targets, unresolved } = dependencies(node);
    for (const target of targets) queue.push({ node: target, path: next });
    for (const problem of unresolved) report(problem, [...next, problem]);
  }
  return [...roots.values()];
}

function traceSymbols(root, checker, sources, forbidden) {
  const links = new Map();
  const proven = new Map();

  function declarations(node) {
    // #1739: The class name alone does not identify the body executed by new.
    if (ts.isNewExpression(node)) {
      const signature = checker.getResolvedSignature(node)?.declaration;
      if (signature) return [signature];
    }
    const reference = declarationReference(node);
    if (!reference) return [];
    let symbol = referenceSymbol(checker, node, reference);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol?.declarations ?? [];
  }

  function dependencies(declaration) {
    let saved = links.get(declaration);
    if (!saved) {
      saved = declarationDependencies(declaration, forbidden, declarations);
      links.set(declaration, saved);
    }
    return saved;
  }

  function follow(first) {
    if (!proven.has(first)) proven.set(first, followDependencies(root, first, dependencies));
    return proven.get(first);
  }

  const resolve = (node) => declarations(node).flatMap(follow);
  const noticePaths = discoverNoticePaths(root, checker, sources, resolve);
  const toastAction = 'src/app/state.ts#Toast.action.run';
  return (node) => [...new Set(resolve(node))].flatMap((chain) => {
    if (!chain.endsWith(toastAction)) return [chain];
    return noticePaths.map((path) => `${chain} -> ${path}`);
  });
}

// #1739: Temporary callback allowances belong to each registration, including callbacks passed as variables.
function discoverNoticePaths(root, checker, sources, resolve) {
  const paths = new Set();
  const visit = (node) => {
    const registration = noticeRegistration(root, checker, node);
    if (registration) {
      const { action, owner, source } = registration;
      paths.add(source);
      if (owner.startsWith('src/app/store.ts#Store.')) {
        collectCallbackPaths(action, resolve, (chain) => paths.add(`${source} -> ${chain}`));
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const source of sources) visit(source);
  return [...paths];
}

function noticeRegistration(root, checker, node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
  const action = node.arguments[2];
  if (node.expression.name.text !== 'toast' || !action) return;
  if (!checker.getNonNullableType(checker.getTypeAtLocation(action)).getProperty('run')) {
    return;
  }
  const receiver = checker.getTypeAtLocation(node.expression.expression);
  if (!capabilityType(checker, receiver)) return;
  let owner = node.parent;
  while (owner.parent && !owner.name) owner = owner.parent;
  const symbol = sourceSymbol(root, owner);
  const message = node.arguments[0].getText().replace(/\s+/g, ' ');
  const callback = action.getText().replace(/\s+/g, ' ');
  return { action, owner: symbol, source: `${symbol}: toast(${message}) -> ${callback}` };
}

function collectCallbackPaths(node, resolve, add) {
  for (const chain of resolve(node)) add(chain);
  ts.forEachChild(node, (child) => collectCallbackPaths(child, resolve, add));
}

function visitScreen(root, source, resolve, forbidden) {
  const file = relative(root, source.fileName);
  const lines = source.text.split(/\r?\n/);
  const hits = [];
  const occurrences = new Map();
  const visit = (node) => {
    const problem = forbidden(node);
    const chains = problem ? [problem] : resolve(node);
    for (const chain of chains) {
      if (trustedShellReference(file, node, chain)) continue;
      const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
      const location = lines[line].trim();
      // #1739: A hit is numbered by its position among the file's hits of the same chain, never by its line text.
      const occurrence = (occurrences.get(chain) ?? 0) + 1;
      occurrences.set(chain, occurrence);
      hits.push({ file, line: line + 1, column: character + 1, source: location, chain, occurrence });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

function structuralNames(root, sources) {
  const declarations = sources.flatMap((source) => source.statements.filter((node) => capabilityDeclaration(node)));
  const symbols = declarations.flatMap((declaration) => declaration.members.map((item) => sourceSymbol(root, item)));
  return new Set(symbols.filter((symbol) => operationRoot(symbol) && !displaySymbols.has(symbol))
    .map((symbol) => symbol.split('.').at(-1)));
}

function capabilityDeclaration(node) {
  return (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node))
    && ['Store', 'Services'].includes(node.name?.text);
}

export function scanOperationSymbols(root, files) {
  const program = scanProgram(root, files);
  const checker = program.getTypeChecker();
  const sources = program.getSourceFiles().filter((source) => relative(root, source.fileName).startsWith('src/'));
  const capabilityNames = structuralNames(root, sources);
  const forbidden = (node) => forbiddenAccess(checker, node, capabilityNames);
  const resolve = traceSymbols(root, checker, sources, forbidden);
  return program.getSourceFiles()
    .filter((source) => screen.test(relative(root, source.fileName)))
    .flatMap((source) => visitScreen(root, source, resolve, forbidden));
}
