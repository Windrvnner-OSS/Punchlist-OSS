// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { stageDesktopFixture } from './desktopFixture';
import { processTimeout } from './hostLifecycleHarness';

test('stages the supplied desktop artifact when its source checkout is unavailable', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'desktop-fixture-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const built = path.join(root, 'artifact');
  const dist = path.join(built, 'dist-desktop');
  mkdirSync(dist, { recursive: true });
  mkdirSync(path.join(built, 'node_modules'));
  writeFileSync(path.join(built, 'package.json'), '{"main":"dist-desktop/main.mjs"}');
  const main = [
    'const artifact = "supplied bundle";',
    'const search = { meaningSearch: flag(true, "Enabled") };',
    'const probe = { fallback: control.models.service === "claude" ? envKey() : void 0, };',
  ].join('\n');
  writeFileSync(path.join(dist, 'main.mjs'), main);
  writeFileSync(path.join(dist, 'preload.cjs'), 'const artifact = "supplied preload";');

  const app = stageDesktopFixture(path.join(root, 'staged'), { built, renderer: false });
  const staged = readFileSync(path.join(app, 'dist-desktop/main.mjs'), 'utf8');
  expect(staged).toContain('const artifact = "supplied bundle";');
  expect(staged).toContain('meaningSearch: flag(false,');
  expect(staged).toContain('fallback: process.env.PUNCHLIST_DESKTOP_FIXTURE_KEY');
  expect(readFileSync(path.join(dist, 'main.mjs'), 'utf8')).toBe(main);
  expect(readFileSync(path.join(app, 'dist-desktop/preload.cjs'), 'utf8')).toContain('supplied preload');
}, processTimeout);
