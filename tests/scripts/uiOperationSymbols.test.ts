// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { scanOperationSymbols } from '../../scripts/ui-operation-symbols.mjs';

const fixture = {
    'src/app/store.ts': `export class Store {
      constructor() {}
      retryOp(id: string): void;
      retryOp(id: string) { void id; }
      now() { this.retryOp('operation'); return 'today'; }
      get() { return { name: 'Deal' }; }
      onNavigate(_callback: (hash: string) => void) {}
      onConnected(_callback: () => void) {}
      toast(_text: string, _glyph: string, _action: import('./state').Toast['action']) {}
      onFailure(id: string) {
        const run = () => this.retryOp(id);
        this.toast('Failed', 'warn', { run });
      }
    }`,
    'src/app/state.ts': 'export interface Toast { action?: { run?: () => void }; }',
    'src/app/actions.ts': `import type { Store } from './store';
      class Worker {
        constructor(store: Store) { store.retryOp('operation'); }
      }
      export function construct(store: Store) { return new Worker(store); }
      export function around(store: Store) {
        store.toast('Could not open', 'warn', { run: () => store.retryOp('operation') });
        store.toast('Could not save', 'warn', { run: () => store.retryOp('operation') });
      }
      export const returned = (store: Store) => ({ get run() { return store.retryOp.bind(store); } });
      export function retryInterruptedImport(store: Store, id: string) { store.retryOp(id); }
      export function hidden(store: Store) {
        const erased: any = store;
        return erased.retryOp('operation');
      }
      export function hiddenAccess(store: Store): { run(): void } {
        const erased: any = store;
        return { run: erased.retryOp };
      }`,
    'src/app/exports.ts': "export { returned as wrapper, retryInterruptedImport as retry } from './actions';",
    'src/ui/capability.ts': 'export type Capability = { retryOp(id: string): void };',
    'src/ui/screen.ts': `import { wrapper as alias, retry } from '../app/exports';
      import type { Store } from '../app/store';
      import { construct, hidden, hiddenAccess } from '../app/actions';
      export function Screen(store: Store) {
        const { run: execute } = alias(store);
        execute('operation');
        retry(store, 'operation');
        hidden(store);
        return store.get().name;
      }
      export function runNotice(toast: import('../app/state').Toast) { toast.action?.run?.(); }
      export function passThrough(store: Store) { return hiddenAccess(store); }
      export function display(store: Store) { return store.now(); }
      export function constructWork(store: Store) { return construct(store); }
      export function computed(store: Store & { readonly extra?: boolean }, key: 'retryOp' | 'undo') {
        store[key]('operation');
      }
      export function erased(store: Store) {
        (store as unknown as { retryOp(id: string): void }).retryOp('operation');
      }
      export function structural(store: { retryOp(id: string): void }) {
        store.retryOp('operation');
      }
      export function reflected(store: Store) {
        Reflect.apply(Reflect.get(store, 'retryOp') as Function, store, ['operation']);
      }
      export function enumerated(store: Store) {
        return Object.values(store);
      }
      export function imported(store: import('./capability').Capability) {
        store.retryOp('operation');
      }
      export function reflectAlias(store: Store) {
        const read = Reflect.get;
        return read(store, 'retryOp');
      }
    `,
    'src/ports/index.ts': 'export interface AiSignIn { signIn(): Promise<void>; }',
    'src/app/rawSignIn.ts': `import type { AiSignIn } from '../ports';
      export const rawSso = (port: AiSignIn) => port.signIn();`,
    'src/ui/rawSignIn.ts': `import type { AiSignIn } from '../ports';
      import { rawSso } from '../app/rawSignIn';
      export function callbacks({ signin }: { signin: AiSignIn }) {
        const alias = signin.signIn;
        return { onSubmit: () => alias(), onClick: () => rawSso(signin) };
      }`,
    'src/app/windowLifecycle.ts': `import type { Store } from './store';
      export function dispatchWindowClose(store: Store, _request: unknown) { store.retryOp('close'); }
      export function flushWindowClose(store: Store) { store.retryOp('close'); }`,
    'src/app/dispatchCatalog.ts': `import type { Store } from './store';
      export function dispatch(store: Store, _request: unknown) { store.retryOp('boot'); }`,
    'src/app/windowRuntime.ts': `import type { Store } from './store';
      export function prepareWindowRuntime(store: Store, _options: object) { store.retryOp('runtime'); }`,
    'src/shell/common.tsx': `import type { Store } from '../app/store';
      import { prepareWindowRuntime } from '../app/windowRuntime';
      export async function run(store: Store, imports?: {}, desktop?: {}, retained?: {}, openingHash?: string) {
        const own = prepareWindowRuntime(store, { imports, desktop, retained, openingHash, });
        store.onNavigate((hash) => { location.hash = hash; });
        store.onConnected(() => window.dispatchEvent(new Event(CONNECTED)));
        await import('../ui/app');
      }
      export function leak(store: Store) { return () => prepareWindowRuntime(store, {}); }
      export async function project(store: Store) { store.onConnected(() => store.retryOp('raw')); }
      export function other(store: Store) {
        function run() { prepareWindowRuntime(store, {}); }
        window.addEventListener('focus', run);
      }`,
    'src/ui/app.ts': 'export const App = {};',
    'src/adapters/mocks.ts': `import type { Store } from '../app/store';
      export function mockFirstPass(repo: Store, _id: string, _name: string, _opts: unknown) {
        repo.retryOp('fixture');
      }`,
    'src/adapters/otherPC.ts': `import type { Store } from '../app/store';
      export class OtherPC {
        edit(store: Store, ...args: unknown[]) { store.retryOp('peer'); }
      }`,
    'src/shell/main.tsx': `import type { Store } from '../app/store';
      import { mockFirstPass } from '../adapters/mocks';
      import { run } from './common.tsx';
      import { OtherPC } from '../adapters/otherPC';
      declare const store: Store; declare const IndexedKeptImports: new () => object;
      void run(store, new IndexedKeptImports());
      window.addEventListener('focus', () => run(store));
      declare const peer: OtherPC, repo: Store, dealId: string, deal: { name: string };
      declare const mockOpts: { onIndexed(): void };
      mockOpts.onIndexed = () => mockFirstPass(repo, dealId, deal.name, mockOpts);
      (window as any).__peer = {
        edit() { const kind = store, recordId = '', cur = {}, patch = {}, by = {}, who = (v: object) => v;
          peer.edit(kind, recordId, { ...cur, ...patch }, who(by)); store.retryOp('raw'); },
      };
      (window as any).other = { edit() { peer.edit(store); } };
      window.addEventListener('focus', () => mockFirstPass(repo, dealId, deal.name, mockOpts));
      mockOpts.onIndexed = { arbitrary: () => mockFirstPass(repo, dealId, deal.name, mockOpts) };
      (window as any).__peer = { arbitrary: () => peer.edit(store), remove() { peer.edit(store); } };
      (window as any).store = store;
      window.addEventListener('click', () => (window as any).store);`,
    'src/app/installCatalog.ts': `import type { Store } from './store';
      export function startInstall(store: Store, _repo: boolean, _ready: () => void) { store.retryOp('install'); }`,
    'src/shell/desktop.tsx': `import { Store } from '../app/store';
      import { startInstall } from '../app/installCatalog';
      import { run } from './common.tsx';
      declare const stage: string, services: Store, available: { repo: boolean };
      declare const imports: object, api: { active?(): boolean };
      declare function resultValue(value: unknown): unknown;
      async function startApp() {
        const store = new Store();
        (window as unknown as { store: Store }).store = store;
        await run(store, imports, () => api.active?.() === true, { localError: undefined, warnings() {} });
      }
      function showStartup() {
        if (stage === 'signin') return;
        else void startApp();
      }
      showStartup(resultValue(await startInstall(services, !!available.repo, showStartup)));
      window.addEventListener('focus', showStartup);`,
    'src/app/fixtures.ts': `import type { Store } from './store';
      import { prepareWindowRuntime } from './windowRuntime';
      export function wrapRuntime(store: Store) { prepareWindowRuntime(store, {}); }`,
    'src/ui/install.ts': `import type { Store } from '../app/store';
      import { startInstall } from '../app/installCatalog';
      export function mount(store: Store) { return { onSubmit: () => startInstall(store, false, () => {}) }; }`,
    'src/ui/lifecycle.ts': `import type { Store } from '../app/store';
      import { dispatch } from '../app/dispatchCatalog';
      import { dispatchWindowClose, flushWindowClose } from '../app/windowLifecycle';
      import { prepareWindowRuntime as setup } from '../app/windowRuntime';
      import { wrapRuntime } from '../app/fixtures';
      export async function admitted(store: Store) { await dispatch(store, { name: 'BootWindow', input: {} }); }
      export function close(store: Store) { dispatchWindowClose(store, { name: 'FlushWindowClose', input: {} }); }
      export function throughAlias(store: Store) { setup(store, {}); }
      export function throughWrapper(store: Store) { wrapRuntime(store); }
      export function throughProp({ runtime }: { runtime: typeof setup }, store: Store) { runtime(store, {}); }
      export function throughCast(store: Store) { (setup as any)(store, {}); }
      export function form(store: Store) { return { onSubmit: () => setup(store, {}) }; }
      export function lifecycle(store: Store) { window.addEventListener('pagehide', () => flushWindowClose(store)); }`,
    'src/shell/common.ts': `import type { Store } from '../app/store';
      declare function mount(props: { run(id: string): void }): void;
      export function run(store: Store) { mount({ run: store.retryOp.bind(store) }); }
    `,
  };

function withFixture(
  check: (hits: ReturnType<typeof scanOperationSymbols>) => void, files: Record<string, string> = fixture,
) {
  const root = mkdtempSync(path.join(tmpdir(), 'punchlist-operation-symbols-'));
  try {
    for (const [file, source] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), source);
    }
    check(scanOperationSymbols(root, Object.keys(files)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it('traces UI operations through aliases, re-exports, callbacks and narrowed shell props', () => {
  withFixture((hits) => {
    expect(hits).toEqual(expect.arrayContaining([
        expect.objectContaining({ file: 'src/ui/screen.ts', line: 5, chain: expect.stringContaining('Store.retryOp') }),
        expect.objectContaining({ file: 'src/ui/screen.ts', line: 7, chain: expect.stringContaining('Store.retryOp') }),
        expect.objectContaining({
          file: 'src/ui/screen.ts', line: 8, chain: expect.stringContaining('#hidden -> unresolved call'),
        }),
        expect.objectContaining({
          file: 'src/ui/screen.ts', line: 11,
          chain: expect.stringMatching(/Toast.action.run.*Store.onFailure.*Store.retryOp/),
        }),
        expect.objectContaining({
          file: 'src/ui/screen.ts', line: 12,
          chain: expect.stringMatching(/#hiddenAccess -> unresolved capability access/),
        }),
        expect.objectContaining({
          file: 'src/shell/common.ts', line: 3, chain: expect.stringContaining('Store.retryOp'),
        }),
      ]));
    expect(hits.some(({ line, file }) => file === 'src/ui/screen.ts' && line === 9)).toBe(false);
  });
});

it.each([
  [13, /Store.now.*Store.retryOp/],
  [14, /#construct.*Worker.constructor.*Store.retryOp/],
  [16, /computed capability/],
  [19, /unchecked cast/],
  [22, /structural capability/],
  [25, /reflective capability/],
  [28, /reflective capability/],
  [31, /structural capability/],
  [35, /reflective capability/],
] as const)('blocks an operation reached from UI fixture line %i', (line, chain) => {
  withFixture((hits) => expect(hits).toContainEqual(expect.objectContaining({
    file: 'src/ui/screen.ts', line, chain: expect.stringMatching(chain),
  })));
});

it('tracks separately the raw notice registrations made by the same worker', () => {
  withFixture((hits) => {
    const paths = hits.filter(({ line, file }) => file === 'src/ui/screen.ts' && line === 11);
    expect(paths.some(({ chain }) => chain.includes("#around: toast('Could not open')"))).toBe(true);
    expect(paths.some(({ chain }) => chain.includes("#around: toast('Could not save')"))).toBe(true);
    expect(paths.some(({ chain }) => chain.endsWith('Toast.action.run'))).toBe(false);
  });
});

it('accepts the exact async and synchronous catalog entry points', () => {
  withFixture((hits) => {
    expect(hits.filter(({ file, line }) => file === 'src/ui/lifecycle.ts' && [6, 7].includes(line))).toEqual([]);
  });
});

it('accepts runtime binding only at the direct shell composition call', () => {
  withFixture((hits) => {
    const shell = hits.filter(({ file }) => file === 'src/shell/common.tsx');
    expect(shell).toEqual([
      expect.objectContaining({ line: 9, chain: expect.stringContaining('prepareWindowRuntime') }),
      expect.objectContaining({ line: 10, chain: 'src/app/store.ts#Store.onConnected' }),
      expect.objectContaining({ line: 10, chain: 'src/app/store.ts#Store.retryOp' }),
      expect.objectContaining({ line: 12, chain: expect.stringContaining('prepareWindowRuntime') }),
      expect.objectContaining({ line: 13, chain: expect.stringContaining('prepareWindowRuntime') }),
    ]);
  });
});

it('blocks raw setup and close work through props, casts, aliases, wrappers and callbacks', () => {
  withFixture((hits) => {
    const lines = hits.filter(({ file, line }) => file === 'src/ui/lifecycle.ts' && line >= 8)
      .map(({ line }) => line);
    expect([...new Set(lines)]).toEqual([8, 9, 10, 11, 12, 13]);
  });
});

it('accepts initial browser mount but follows a mount wrapper used as an event callback', () => {
  withFixture((hits) => {
    const mounts = hits.filter(({ file, chain }) =>
      file === 'src/shell/main.tsx' && chain.startsWith('src/shell/common.tsx#run -> '));
    expect([...new Set(mounts.map(({ line }) => line))]).toEqual([7]);
  });
});

it('accepts desktop Store composition and startup handoff at their installation sites', () => {
  withFixture((hits) => {
    const shell = hits.filter(({ file }) => file === 'src/shell/desktop.tsx');
    expect([...new Set(shell.map(({ line }) => line))]).toEqual([17]);
  });
});

it('keeps pre-Store install composition out of screen callbacks', () => {
  withFixture((hits) => {
    expect(hits).toContainEqual(expect.objectContaining({
      file: 'src/ui/install.ts', line: 3, chain: expect.stringContaining('startInstall'),
    }));
  });
});

it('recognizes only browser fixture seeding, named test globals and peer controls', () => {
  withFixture((hits) => {
    const browser = hits.filter(({ file, line }) => file === 'src/shell/main.tsx' && line >= 10 && line <= 16);
    expect(browser.map(({ line, chain }) => [line, chain])).toEqual([
      [13, 'src/app/store.ts#Store.retryOp'],
      [15, 'unresolved capability access'],
      [15, 'unchecked cast'],
      [15, 'src/adapters/otherPC.ts#OtherPC.edit -> src/app/store.ts#Store.retryOp'],
      [16, 'src/adapters/mocks.ts#mockFirstPass -> src/app/store.ts#Store.retryOp'],
    ]);
  });
});

it('blocks extra fixture callbacks, mismatched peer methods and reads of the published Store', () => {
  withFixture((hits) => {
    const browser = hits.filter(({ file, line }) => file === 'src/shell/main.tsx' && line >= 17);
    expect(browser.map(({ line }) => line)).toEqual([17, 18, 18, 20, 20]);
  });
});

it('keeps the mounted SSO form behind the validated setup entry', () => {
  const hits = scanOperationSymbols(process.cwd(), ['src/ui/signin.tsx']);
  expect(hits.filter(({ chain }) => chain.includes('AiSignIn.signIn'))).toEqual([]);
});

it('rejects raw SSO through form props, aliases and wrappers', () => {
  withFixture((hits) => {
    const paths = hits.filter(({ file }) => file === 'src/ui/rawSignIn.ts');
    expect(paths).toEqual(expect.arrayContaining([
      expect.objectContaining({ line: 4, chain: 'src/ports/index.ts#AiSignIn.signIn' }),
      expect.objectContaining({
        line: 5, chain: 'src/app/rawSignIn.ts#rawSso -> src/ports/index.ts#AiSignIn.signIn',
      }),
    ]));
  });
});

it('rejects extra calls in a shell composition and extra uses of known browser test hooks', () => {
  const common = fixture['src/shell/common.tsx'].replace(
    'await import', "prepareWindowRuntime(store, { extra: true });\n        await import",
  );
  const browser = fixture['src/shell/main.tsx'] + `
    const added = (window as any).__down;
    (window as any).__peer = { edit() { peer.edit(store); } };
  `;
  withFixture((hits) => {
    expect(hits).toEqual(expect.arrayContaining([
      expect.objectContaining({
        file: 'src/shell/common.tsx', line: 7, chain: expect.stringContaining('prepareWindowRuntime'),
      }),
      expect.objectContaining({ file: 'src/shell/main.tsx', line: 21, chain: 'unchecked cast' }),
      expect.objectContaining({ file: 'src/shell/main.tsx', line: 22, chain: expect.stringContaining('OtherPC.edit') }),
    ]));
  }, { ...fixture, 'src/shell/common.tsx': common, 'src/shell/main.tsx': browser });
});

it('scans raw Store actions in the lifecycle shell', () => {
  const raw = `import type { Store } from '../app/store';
    export function listen(store: Store) {
      window.addEventListener('focus', () => store.retryOp('raw'));
    }`;
  const runtime = 'src/shell/windowRuntime.ts';
  withFixture((hits) => {
    expect(hits).toContainEqual(expect.objectContaining({
      file: runtime, line: 3, chain: 'src/app/store.ts#Store.retryOp',
    }));
  }, { ...fixture, [runtime]: raw });
});

it('rejects a duplicate cleanup registration even when it copies the exact shell call', () => {
  const common = fixture['src/shell/common.tsx'].replace(
    'await import', 'own(watchWindow(catalog));\n        own(watchWindow(catalog));\n        await import',
  ).replace('const own =', 'const catalog = {}; const watchWindow = (_value: object) => () => {}; const own =');
  const runtime = fixture['src/app/windowRuntime.ts'].replace(
    "store.retryOp('runtime');", "store.retryOp('runtime'); return (_stop: () => void) => {};",
  );
  withFixture((hits) => {
    const calls = hits.filter(({ file, source, chain }) =>
      file === 'src/shell/common.tsx' && source === 'own(watchWindow(catalog));'
      && chain.includes('prepareWindowRuntime'));
    expect(calls.map(({ line }) => line)).toEqual([7, 8]);
  }, { ...fixture, 'src/shell/common.tsx': common, 'src/app/windowRuntime.ts': runtime });
});

it('rejects other calls to the desktop startup workers', () => {
  const desktop = fixture['src/shell/desktop.tsx']
    .replace('warnings() {} });', 'warnings() {} });\n        await run(store, { extra: true });')
    .replace('window.addEventListener', "startInstall(services, false, () => {});\n      window.addEventListener");
  withFixture((hits) => {
    const rejected = hits.filter(({ file }) => file === 'src/shell/desktop.tsx');
    expect(rejected).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'await run(store, { extra: true });',
        chain: expect.stringContaining('src/shell/common.tsx#run') }),
      expect.objectContaining({ source: 'startInstall(services, false, () => {});',
        chain: expect.stringContaining('startInstall') }),
    ]));
  }, { ...fixture, 'src/shell/desktop.tsx': desktop });
});

it('numbers the hits of one chain in a file by position, whatever the text of their lines', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'punchlist-operation-numbers-'));
  const sources = {
    'src/app/store.ts': 'export class Store { retryOp(id: string) { void id; } }',
    'src/ui/screen.ts': `import type { Store } from '../app/store';
      export function first(store: Store) { store.retryOp('a'); }
      export function second(store: Store) { store.retryOp('a very different line'); }`,
  };
  try {
    for (const [file, source] of Object.entries(sources)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), source);
    }
    const hits = scanOperationSymbols(root, Object.keys(sources));
    expect(hits.filter(({ chain }) => chain.includes('Store.retryOp')).map(({ occurrence }) => occurrence))
      .toEqual([1, 2]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
