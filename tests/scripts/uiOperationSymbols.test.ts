// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { scanOperationSymbols } from '../../scripts/ui-operation-symbols.mjs';

const fixture = {
    'src/app/store.ts': `export class Store {
      retryOp(id: string): void;
      retryOp(id: string) { void id; }
      now() { this.retryOp('operation'); return 'today'; }
      get() { return { name: 'Deal' }; }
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
    'src/shell/common.ts': `import type { Store } from '../app/store';
      declare function mount(props: { run(id: string): void }): void;
      export function run(store: Store) { mount({ run: store.retryOp.bind(store) }); }
    `,
  };

function withFixture(check: (hits: ReturnType<typeof scanOperationSymbols>) => void) {
  const root = mkdtempSync(path.join(tmpdir(), 'punchlist-operation-symbols-'));
  try {
    for (const [file, source] of Object.entries(fixture)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), source);
    }
    check(scanOperationSymbols(root, Object.keys(fixture)));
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
