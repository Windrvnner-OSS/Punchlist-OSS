import fs from 'node:fs';
import path from 'node:path';
import { replaceFixtureSource } from './fixtureSource.ts';

export function desktopFixtureLaunch(appDir: string, home: string, env: NodeJS.ProcessEnv) {
  const args = [...(process.getuid?.() === 0 || process.env.CI ? ['--no-sandbox'] : []), appDir];
  return { args, env: { ...fixtureEnv(), PUNCHLIST_HOME: home, ...env } };
}

function fixtureEnv() {
  const excluded = ['PUNCHLIST_AI_KEY', 'PUNCHLIST_LIVE', 'PUNCHLIST_AI_CHECK', 'PUNCHLIST_DESKTOP_FIXTURE_KEY'];
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !excluded.includes(name.toUpperCase())));
}

export function stageDesktopFixture(appDir: string, { built = process.cwd(), renderer = true } = {}): string {
  fs.mkdirSync(appDir, { recursive: true });
  fs.copyFileSync(path.join(built, 'package.json'), path.join(appDir, 'package.json'));
  fs.symlinkSync(path.join(built, 'node_modules'), path.join(appDir, 'node_modules'), 'junction');
  if (renderer) fs.symlinkSync(path.join(built, 'dist'), path.join(appDir, 'dist'), 'junction');
  const desktop = 'dist-desktop';
  fs.cpSync(path.join(built, desktop), path.join(appDir, desktop), { recursive: true });
  const main = path.join(appDir, desktop, 'main.mjs');
  fs.writeFileSync(main, fixtureMain(fs.readFileSync(main, 'utf8')));
  return appDir;
}

function fixtureMain(source: string): string {
  // Adjust only the fixture copy so --app-dir can still run a supplied bundle.
  const enabled = 'meaningSearch: flag(true,';
  const off = source.includes(enabled) ? replaceFixtureSource(source, enabled, 'meaningSearch: flag(false,') : source;
  return replaceFixtureSource(off,
    'fallback: control.models.service === "claude" ? envKey() : void 0,',
    'fallback: process.env.PUNCHLIST_DESKTOP_FIXTURE_KEY,');
}
