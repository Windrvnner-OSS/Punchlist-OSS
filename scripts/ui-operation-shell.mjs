import { ts } from '@ts-morph/common';

// #1739: Trust direct shell composition at its entry site. A screen reaching the same worker still gets its chain.
function directCallOwner(node) {
  let expression = node.parent;
  if (!ts.isCallExpression(expression) || expression.expression !== node) return;
  while (ts.isAwaitExpression(expression.parent) || ts.isVoidExpression(expression.parent)) {
    expression = expression.parent;
  }
  if (ts.isVariableDeclaration(expression.parent) && expression.parent.initializer === expression) {
    expression = expression.parent.parent.parent;
  } else if (ts.isExpressionStatement(expression.parent)) {
    expression = expression.parent;
  } else {
    return;
  }
  while (ts.isIfStatement(expression.parent)) expression = expression.parent;
  const block = expression.parent;
  if (ts.isSourceFile(block)) return '';
  if (ts.isBlock(block) && ts.isFunctionDeclaration(block.parent) && ts.isSourceFile(block.parent.parent)) {
    return block.parent.name?.text;
  }
}

const installCall = 'startInstall(services, !!available.repo, showStartup)';
const installHandoff = `showStartup(resultValue(await ${installCall}))`;

function initialInstall(call) {
  if (!ts.isCallExpression(call) || call.getText() !== installCall || !ts.isAwaitExpression(call.parent)) return false;
  const show = call.parent.parent.parent;
  return ts.isCallExpression(show) && show.getText() === installHandoff && directCallOwner(show.expression) === '';
}

function desktopMount(call) {
  if (!ts.isCallExpression(call) || call.expression.getText() !== 'run') return false;
  const [store, imports, active, retained] = call.arguments;
  if (call.arguments.length !== 4 || store.getText() !== 'store' || imports.getText() !== 'imports') return false;
  if (active.getText() !== '() => api.active?.() === true' || !ts.isObjectLiteralExpression(retained)) return false;
  return retained.properties.map((prop) => prop.name?.getText()).join(',') === 'localError,warnings';
}

function desktopStartup(node, chain, owner) {
  const call = node.parent;
  if (owner === 'startApp' && chain.startsWith('src/shell/common.tsx#run -> ')) return desktopMount(call);
  if (chain.startsWith('src/app/installCatalog.ts#startInstall -> ')) {
    return ts.isCallExpression(call) && call.expression === node && initialInstall(call);
  }
  const start = 'src/shell/desktop.tsx#startApp -> ';
  const show = 'src/shell/desktop.tsx#showStartup -> ';
  if (owner === 'showStartup' && chain.startsWith(start)) return call.getText() === 'startApp()';
  if (!chain.startsWith(show + start)) return false;
  if (owner === '' && call.getText() === installHandoff) return true;
  return initialInstall(call) && call.arguments.at(-1) === node;
}

const commands = 'src/app/commands/all.ts#COMMANDS -> ';
const csv = 'src/adapters/spreadsheet.ts#csvCodec -> ';

function storeInitializer(node) {
  if (!ts.isNewExpression(node) || node.expression.getText() !== 'Store') return;
  const declaration = node.parent;
  if (!ts.isVariableDeclaration(declaration) || declaration.name.getText() !== 'store') return;
  return declaration.parent.parent.parent;
}

function storeCommands(node, chain, store) {
  return chain.startsWith(commands) && store.arguments?.[1] === node && node.getText() === 'COMMANDS';
}

function desktopStore(node, chain) {
  const store = ts.isNewExpression(node) ? node : ancestor(node, ts.isNewExpression);
  if (store && storeInitializer(store)?.parent?.name?.text === 'startApp') {
    if (chain === 'src/app/store.ts#Store.constructor' && node === store) return true;
    if (storeCommands(node, chain, store)) return true;
    const initializer = node.parent;
    if (chain.startsWith(csv) && initializer.getText() === 'services.sheets ?? csvCodec'
      && initializer.parent.name?.getText() === 'sheets' && initializer.parent.parent === store.arguments?.[0]) {
      return true;
    }
  }
  const assignment = node.parent;
  if (!chain.startsWith('src/shell/desktop.tsx#store -> ')) return false;
  if (desktopMount(assignment) && assignment.arguments[0] === node
    && directCallOwner(assignment.expression) === 'startApp') return true;
  return ts.isBinaryExpression(assignment) && assignment.right === node
    && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && assignment.left.getText() === '(window as unknown as { store: Store }).store';
}

function topLevelAssignment(node) {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && ts.isExpressionStatement(node.parent) && ts.isSourceFile(node.parent.parent);
}

const browserReads = new Map([
  ['!!(window as any).__down', 'mockOpts'],
  ['(window as any).__pdf as Record<string, { url: string; pages?: number }> | undefined', 'm'],
  ['(window as any).__fail as Record<string, boolean> | undefined', 'presetFail'],
  ['typeof (window as any).__folderWait', 'if'],
  ['FOLDER_TIMING.wait = (window as any).__folderWait', 'if'],
  ['(window as any).__sheets?.[name]', 'given'],
  ['(window as any).__oneDrive !== false', 'repo'],
  ['(window as any).__signin as { signedIn?: boolean; sso?: boolean; apiKey?: boolean } | undefined', 'si'],
]);

function ancestor(node, predicate) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (predicate(parent)) return parent;
  }
}

function exactBrowserRead(node, site) {
  if (site === 'if') {
    const condition = ancestor(node, ts.isIfStatement);
    return condition && ts.isSourceFile(condition.parent)
      && condition.expression.getText() === "typeof (window as any).__folderWait === 'number'";
  }
  const declaration = ancestor(node, ts.isVariableDeclaration);
  if (site === 'm') {
    const handler = enclosingHandler(node);
    return declaration?.name.getText() === 'm' && handler && ts.isArrowFunction(handler)
      && topLevelAssignment(handler.parent) && handler.parent.left.getText() === 'mockOpts.pdf';
  }
  if (site === 'given') {
    const handler = enclosingHandler(node);
    return declaration?.name.getText() === 'given' && handler && ts.isMethodDeclaration(handler)
      && handler.name.getText() === 'read' && ancestor(handler, ts.isVariableDeclaration)?.name.getText() === 'sheets';
  }
  return declaration?.name.getText() === site && ts.isSourceFile(declaration.parent.parent.parent);
}

function presetFailureAssignment(context) {
  return context.getText() === '(window as any).__fail = presetFail'
    && ts.isExpressionStatement(context.parent)
    && context.parent.parent.getText() === 'if (presetFail) (window as any).__fail = presetFail;'
    && ts.isSourceFile(context.parent.parent.parent);
}

function browserTestGlobal(node) {
  if (ts.isElementAccessExpression(node) && node.getText() === '(window as any).__sheets?.[name]') {
    return exactBrowserRead(node, 'given');
  }
  if (ts.isAsExpression(node)) {
    node = node.parent.parent;
  }
  if (!ts.isPropertyAccessExpression(node) || node.expression.getText() !== '(window as any)') return false;
  const context = node.parent;
  const read = context.getText() === '!(window as any).__down' ? context.parent : context;
  const site = browserReads.get(read.getText());
  if (site && exactBrowserRead(read, site)) return true;
  if (presetFailureAssignment(context)) return true;
  if (node.name.text === 'store') {
    return topLevelAssignment(context) && context.getText() === '(window as any).store = store';
  }
  return node.name.text === '__peer' && topLevelAssignment(context) && context.left === node
    && ts.isObjectLiteralExpression(context.right);
}

function enclosingHandler(node) {
  let owner = node.parent;
  while (owner && !ts.isFunctionLike(owner)) owner = owner.parent;
  return owner;
}

const peerCalls = new Map([
  ['peer.edit(kind, recordId, { ...cur, ...patch }, who(by))', 'edit'],
  ['peer.change(kind, recordId, { ...cur, ...patch }, who(by))', 'change'],
  ["peer.remove(recordId.startsWith('q_') ? 'question' : 'finding', recordId, who(by))", 'remove'],
  ['peer.deleteDeal(dealId, who(by), unseen ? {} : undefined)', 'deleteDeal'],
  ['peer.seen({ by: p.by, from: p.label, at: p.lastChangeAt })', 'sync'],
  ['peer.hold(d, from)', 'sync'],
  ['peer.holding()', 'sync'],
  ['peer.release(d)', 'sync'],
  ['peer.create(kind, id, { ...like, ...patch, id, rev: 0, createdAt: at, updatedAt: at }, like.dealId, who())', 'add'],
]);

function soleCall(handler, call) {
  let count = 0;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.getText() === call.getText()) count++;
    ts.forEachChild(node, visit);
  };
  visit(handler);
  return count === 1;
}

function browserFixture(node, chain) {
  if ((chain === 'unchecked cast' || chain === 'unresolved capability access') && browserTestGlobal(node)) return true;
  const call = node.parent;
  if (!ts.isCallExpression(call) || call.expression !== node) return false;
  const handler = enclosingHandler(node);
  if (!handler || !soleCall(handler, call)) return false;
  if (chain.startsWith('src/adapters/mocks.ts#mockFirstPass -> ')) {
    return call.getText() === 'mockFirstPass(repo, dealId, deal.name, mockOpts)'
      && ts.isArrowFunction(handler) && topLevelAssignment(handler.parent)
      && handler.parent.right === handler && handler.parent.left.getText() === 'mockOpts.onIndexed';
  }
  if (!chain.startsWith('src/adapters/otherPC.ts#OtherPC.')) return false;
  return ts.isMethodDeclaration(handler) && peerCalls.get(call.getText()) === handler.name.getText()
    && ts.isObjectLiteralExpression(handler.parent) && topLevelAssignment(handler.parent.parent)
    && handler.parent.parent.right === handler.parent
    && handler.parent.parent.left.getText() === '(window as any).__peer';
}

const demoStore = 'src/shell/main.tsx#store -> ';
const demoMount = 'run(store, new IndexedKeptImports())';
const repoOpen = 'BrowserRepository.open(() => person, () => testWindow.__oneDrive !== false)';
const demoServiceSites = new Map([
  ['src/shell/main.tsx#repo -> ', new Set(['repo', 'mockAi(mockOpts, repo)'])],
  ['src/adapters/mocks.ts#mockAi -> ', new Set(['mockAi(mockOpts, repo)'])],
  ['src/adapters/mocks.ts#browserFiles -> ', new Set(['fs: browserFiles'])],
  ['src/shell/main.tsx#sheets -> ', new Set(['sheets'])],
]);

function browserComposition(node, chain) {
  const parent = node.parent;
  if (chain.startsWith(demoStore)) {
    return (topLevelAssignment(parent) && parent.getText() === '(window as any).store = store')
      || (ts.isCallExpression(parent) && parent.arguments[0] === node
        && parent.getText() === demoMount && directCallOwner(parent.expression) === '');
  }
  const store = ts.isNewExpression(node) ? node : ancestor(node, ts.isNewExpression);
  if (!store || !ts.isSourceFile(storeInitializer(store) ?? store)) return false;
  if (chain === 'src/app/store.ts#Store.constructor' && node === store) return true;
  if (storeCommands(node, chain, store)) return true;
  const property = ancestor(node, (entry) => entry.parent === store.arguments?.[0]);
  return [...demoServiceSites].some(([prefix, sites]) =>
    chain.startsWith(prefix) && (sites.has(parent.getText()) || sites.has(property?.getText())));
}

function mockSpreadsheet(node, chain) {
  const handler = enclosingHandler(node);
  const sheets = ancestor(node, ts.isVariableDeclaration);
  const expression = node.parent.getText();
  if (chain.startsWith(csv)) {
    return ts.isSpreadAssignment(node.parent) && expression === '...csvCodec'
      && sheets?.name.getText() === 'sheets' && ts.isSourceFile(sheets.parent.parent.parent);
  }
  if (!handler || !ts.isMethodDeclaration(handler) || handler.name.getText() !== 'read'
    || ancestor(handler, ts.isVariableDeclaration)?.name.getText() !== 'sheets') return false;
  if (chain === 'src/ports/index.ts#SpreadsheetCodec.read') {
    return expression === 'csvCodec.read(bytes, name, opts)' && soleCall(handler, node.parent);
  }
  if (chain.startsWith('src/domain/sheets.ts#tableFrom -> ')) {
    return expression === 'tableFrom(given, opts)' && soleCall(handler, node.parent);
  }
  const returned = ancestor(node, ts.isReturnStatement);
  const value = returned?.expression;
  return chain.startsWith('src/shell/main.tsx#t -> src/domain/sheets.ts#tableFrom -> ')
    && value && ts.isConditionalExpression(value) && value.condition.getText() === 't'
    && (value.condition === node || (node.parent.getText() === 'value: t' && node.parent.parent === value.whenTrue));
}

const peerReads = new Map([
  ...[...peerCalls].filter(([, method]) => ['edit', 'change', 'remove'].includes(method))
    .map(([call, method]) => [`read(${call})`, new Set([method])]),
  ['read(undefined)', new Set(['deleteDeal', 'sync'])],
  ['read(id)', new Set(['add'])],
]);

function peerProjection(node, chain) {
  const handler = enclosingHandler(node);
  if (!handler) return false;
  const call = node.parent;
  if (chain.startsWith('src/adapters/browserRepository.ts#BrowserRepository.sync -> ')) {
    return ts.isArrowFunction(handler) && ts.isVariableDeclaration(handler.parent)
      && handler.parent.name.getText() === 'read' && ts.isSourceFile(handler.parent.parent.parent.parent)
      && call.getText() === 'repo.sync()' && soleCall(handler, call);
  }
  if (!ts.isMethodDeclaration(handler) || !ts.isObjectLiteralExpression(handler.parent)) return false;
  const assignment = handler.parent.parent;
  if (!topLevelAssignment(assignment) || assignment.left.getText() !== '(window as any).__peer') {
    return false;
  }
  if (chain.startsWith('src/shell/main.tsx#read -> src/adapters/browserRepository.ts#BrowserRepository.sync -> ')) {
    return peerReads.get(call.getText())?.has(handler.name.getText()) && soleCall(handler, call);
  }
  if (handler.name.getText() !== 'add') return false;
  if (chain === 'src/ports/index.ts#Ids.next') {
    return call.getText() === "ulidIds.next(kind === 'question' ? 'q' : 'f')" && soleCall(handler, call);
  }
  const creates = ts.isCallExpression(call) && peerCalls.get(call.getText()) === 'add';
  return chain.startsWith('src/shell/main.tsx#id -> src/ports/index.ts#Ids.next')
    && (['id', 'read(id)'].includes(call.getText()) || creates);
}

function browserRepository(node, chain, owner) {
  const call = node.parent;
  const open = 'src/adapters/browserRepository.ts#BrowserRepository.open -> ';
  if (chain.startsWith(open)) return owner === '' && call.getText() === repoOpen;
  if (!chain.startsWith('src/shell/main.tsx#repo -> ' + open)) return false;
  const handler = enclosingHandler(node);
  return call.getText() === 'mockFirstPass(repo, dealId, deal.name, mockOpts)' && handler
    && topLevelAssignment(handler.parent) && handler.parent.left.getText() === 'mockOpts.onIndexed'
    && soleCall(handler, call);
}

function runtimeBinding(node, chain) {
  if (!chain.startsWith('src/app/windowRuntime.ts#prepareWindowRuntime -> ')) return false;
  const call = node.parent;
  if (!ts.isCallExpression(call) || !ts.isVariableDeclaration(call.parent)) return false;
  if (call.parent.name.getText() !== 'own') return false;
  const expected = 'prepareWindowRuntime(store, { imports, desktop, retained, openingHash, })';
  return call.getText().replace(/\s+/g, ' ') === expected;
}

const shellCleanups = new Set([
  'own(watchWindow(catalog))',
  'own(installCloseGuard(store))',
  'own(followTheme(store))',
  'own(store.onNavigate((hash) => { location.hash = hash; }))',
  'own(store.onConnected(() => window.dispatchEvent(new Event(CONNECTED))))',
]);
const shellHooks = new Map([
  ['src/app/store.ts#Store.onNavigate', 'store.onNavigate((hash) => { location.hash = hash; })'],
  ['src/app/store.ts#Store.onConnected', 'store.onConnected(() => window.dispatchEvent(new Event(CONNECTED)))'],
]);

function commonShell(node, chain, owner) {
  if (chain === 'unresolved call' && ts.isCallExpression(node) && node.getText() === "import('../ui/app')") {
    return directCallOwner(node.expression) === 'run';
  }
  const call = node.parent;
  if (ts.isCallExpression(call) && call.expression === node && call.getText() === shellHooks.get(chain)) {
    const outer = call.parent;
    return owner === 'run' || (ts.isCallExpression(outer) && shellCleanups.has(outer.getText())
      && directCallOwner(outer.expression) === 'run');
  }
  if (owner !== 'run') return false;
  if (chain.startsWith('src/shell/common.tsx#own -> src/app/windowRuntime.ts#prepareWindowRuntime -> ')) {
    const handler = enclosingHandler(call);
    return handler && shellCleanups.has(call.getText()) && soleCall(handler, call);
  }
  return runtimeBinding(node, chain);
}

export function trustedShellReference(file, node, chain) {
  const owner = directCallOwner(node);
  if (file === 'src/shell/common.tsx') return commonShell(node, chain, owner);
  if (file === 'src/shell/main.tsx') {
    const mount = owner === '' && node.parent.getText() === demoMount
      && chain.startsWith('src/shell/common.tsx#run -> ');
    return mount || browserFixture(node, chain) || browserComposition(node, chain)
      || mockSpreadsheet(node, chain) || browserRepository(node, chain, owner) || peerProjection(node, chain);
  }
  if (file === 'src/shell/desktop.tsx') return desktopStartup(node, chain, owner) || desktopStore(node, chain);
  return false;
}
