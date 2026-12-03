import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright';
import { build } from 'vite';
import { replaceFixtureSource as replace } from './fixtureSource.ts';

const checkout = process.cwd();

function rendererProbe(mode) {
  return {
    name: 'host-paint-fixture',
    enforce: 'pre',
    transform(source, id) {
      const file = id.replaceAll('\\', '/');
      if (file.endsWith('/src/shell/desktop.tsx')) {
        source = replace(source, '  const store = new Store({', '  const authority = new Store({');
        source = replace(source, '  (window as unknown as { store:', `
          const store = paintWindow(authority, ${JSON.stringify(mode)});
          (window as unknown as { store:
        `);
        return `import { paintWindow } from '../../tests/desktop/hostPaintWindow.mjs';\n` + source;
      }
      if (file.endsWith('/src/app/fieldSave.ts')) {
        return replace(source, 'this.timer = setTimeout(() => void this.save(this.input.text(), commit), debounceMs);',
          'this.timer = window.paintFieldTimer(() => void this.save(this.input.text(), commit), debounceMs);');
      }
    },
  };
}

async function stage(root, mode, built) {
  const appDir = path.join(root, mode);
  fs.mkdirSync(appDir);
  fs.cpSync(path.join(built, 'dist-desktop'), path.join(appDir, 'dist-desktop'), { recursive: true });
  fs.copyFileSync(path.join(built, 'package.json'), path.join(appDir, 'package.json'));
  fs.symlinkSync(path.join(built, 'node_modules'), path.join(appDir, 'node_modules'), 'junction');
  await build({
    plugins: [rendererProbe(mode)],
    logLevel: 'warn',
    build: { outDir: path.join(appDir, 'dist'), emptyOutDir: true, sourcemap: false },
  });
  return appDir;
}

export async function openPaint(appDir, home) {
  const live = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !['PUNCHLIST_AI_KEY', 'PUNCHLIST_LIVE', 'PUNCHLIST_AI_CHECK'].includes(name.toUpperCase())));
  const app = await electron.launch({
    args: [...(process.getuid?.() === 0 || process.env.CI ? ['--no-sandbox'] : []), appDir],
    env: {
      ...live, PUNCHLIST_HOME: home, PUNCHLIST_LIVE: '1', PUNCHLIST_AI_KEY: 'test-key',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    },
  });
  try {
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.setContentSize(1280, 736);
      window.webContents.setZoomFactor(1);
    });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => window.store?.get().boot.stage === 'ready');
    return { app, page };
  } catch (error) {
    await app.close();
    throw error;
  }
}

function homeFor(root, label, originalShared) {
  const home = path.join(root, label);
  const shared = path.join(home, 'shared');
  fs.mkdirSync(path.join(home, 'local'), { recursive: true });
  if (originalShared) fs.cpSync(originalShared, shared, { recursive: true });
  else fs.mkdirSync(shared);
  const settings = path.join(home, 'local', 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ sharedFolder: shared }));
  return { home, shared };
}

export async function stagePaint(built = checkout) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-paint-'));
  const clean = () => fs.rmSync(root, { recursive: true, force: true });
  try {
    const baseline = await stage(root, 'baseline', built);
    const candidate = await stage(root, 'candidate', built);
    const seed = homeFor(root, 'seed');
    const { app, page } = await openPaint(baseline, seed.home);
    try {
      await page.evaluate(() => window.paint.seed());
    } finally {
      await app.close();
    }
    return {
      baseline, candidate, clean,
      clone: (label) => homeFor(root, label, seed.shared).home,
    };
  } catch (error) {
    clean();
    throw error;
  }
}
