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

function initialInstall(call) {
  if (!ts.isCallExpression(call) || call.expression.getText() !== 'startInstall') return false;
  if (directCallOwner(call.expression) === '') return true;
  const awaited = call.parent;
  const result = awaited.parent;
  const show = result.parent;
  return ts.isAwaitExpression(awaited) && ts.isCallExpression(result)
    && result.expression.getText() === 'resultValue' && ts.isCallExpression(show)
    && show.expression.getText() === 'showStartup' && directCallOwner(show.expression) === '';
}

function desktopStartup(node, chain, owner) {
  if (owner === 'startApp' && chain.startsWith('src/shell/common.tsx#run -> ')) return true;
  const call = node.parent;
  if (chain.startsWith('src/app/installCatalog.ts#startInstall -> ')) {
    return ts.isCallExpression(call) && call.expression === node && initialInstall(call);
  }
  const start = 'src/shell/desktop.tsx#startApp -> ';
  const show = 'src/shell/desktop.tsx#showStartup -> ';
  if (owner === 'showStartup' && chain.startsWith(start)) return true;
  if (!chain.startsWith(show + start)) return false;
  if (owner === '') return true;
  return initialInstall(call) && call.arguments.at(-1) === node;
}

function desktopStore(node, chain) {
  if (chain === 'src/app/store.ts#Store.constructor' && ts.isNewExpression(node)) {
    const declaration = node.parent;
    return ts.isVariableDeclaration(declaration) && declaration.name.getText() === 'store'
      && declaration.parent.parent.parent.parent.name?.text === 'startApp';
  }
  const assignment = node.parent;
  if (!chain.startsWith('src/shell/desktop.tsx#store -> ')) return false;
  if (ts.isCallExpression(assignment) && assignment.arguments[0] === node
    && assignment.expression.getText() === 'run' && directCallOwner(assignment.expression) === 'startApp') return true;
  return ts.isBinaryExpression(assignment) && assignment.right === node
    && assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && assignment.left.getText() === '(window as unknown as { store: Store }).store';
}

const browserTestGlobals = new Set([
  '__down', '__fail', '__folderWait', '__oneDrive', '__pdf', '__peer', '__sheets', '__signin',
]);

function topLevelAssignment(node) {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && ts.isExpressionStatement(node.parent) && ts.isSourceFile(node.parent.parent);
}

function browserTestGlobal(node) {
  if (ts.isAsExpression(node)) node = node.parent.parent;
  if (!ts.isPropertyAccessExpression(node) || node.expression.getText() !== '(window as any)') return false;
  if (browserTestGlobals.has(node.name.text) && node.name.text !== '__peer') return true;
  return ['__peer', 'store'].includes(node.name.text)
    && topLevelAssignment(node.parent) && node.parent.left === node;
}

function enclosingHandler(node) {
  let owner = node.parent;
  while (owner && !ts.isFunctionLike(owner)) owner = owner.parent;
  return owner;
}

const browserPeerMethods = new Map([
  ['edit', 'edit'], ['change', 'change'], ['remove', 'remove'], ['deleteDeal', 'deleteDeal'],
  ['seen', 'sync'], ['hold', 'sync'], ['holding', 'sync'], ['release', 'sync'], ['create', 'add'],
]);

function browserFixture(node, chain) {
  if ((chain === 'unchecked cast' || chain === 'unresolved capability access') && browserTestGlobal(node)) return true;
  if (chain.startsWith('src/adapters/mocks.ts#mockFirstPass -> ')) {
    const handler = enclosingHandler(node);
    return !!handler && ts.isArrowFunction(handler) && topLevelAssignment(handler.parent)
      && handler.parent.right === handler && handler.parent.left.getText() === 'mockOpts.onIndexed';
  }
  const peer = 'src/adapters/otherPC.ts#OtherPC.';
  const [origin] = chain.split(' -> ', 1);
  if (!origin.startsWith(peer)) return false;
  const method = browserPeerMethods.get(origin.slice(peer.length));
  const handler = enclosingHandler(node);
  return !!method && !!handler && ts.isMethodDeclaration(handler) && handler.name.getText() === method
    && ts.isObjectLiteralExpression(handler.parent) && topLevelAssignment(handler.parent.parent)
    && handler.parent.parent.right === handler.parent
    && handler.parent.parent.left.getText() === '(window as any).__peer';
}

export function trustedShellReference(file, node, chain) {
  if (file === 'src/shell/common.tsx' && chain === 'unresolved call' && ts.isCallExpression(node)
    && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length === 1
    && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === '../ui/app') {
    return directCallOwner(node.expression) === 'run';
  }
  if (file === 'src/shell/common.tsx' && ts.isCallExpression(node.parent)
    && node.parent.expression === node && ts.isCallExpression(node.parent.parent)
    && node.parent.parent.expression.getText() === 'own' && directCallOwner(node.parent.parent.expression) === 'run') {
    return chain === 'src/app/store.ts#Store.onNavigate' || chain === 'src/app/store.ts#Store.onConnected';
  }
  const owner = directCallOwner(node);
  if (file === 'src/shell/main.tsx') {
    return (owner === '' && chain.startsWith('src/shell/common.tsx#run -> ')) || browserFixture(node, chain);
  }
  if (file === 'src/shell/desktop.tsx') {
    return desktopStartup(node, chain, owner) || desktopStore(node, chain);
  }
  if (file !== 'src/shell/common.tsx' || owner !== 'run') return false;
  return chain === 'src/app/store.ts#Store.onNavigate'
    || chain === 'src/app/store.ts#Store.onConnected'
    || chain.startsWith('src/app/windowRuntime.ts#prepareWindowRuntime -> ')
    || chain.startsWith('src/shell/common.tsx#own -> src/app/windowRuntime.ts#prepareWindowRuntime -> ');
}
