// @vitest-environment node
import { processTimeout } from '../deadlines';
// The guard behind "No error is thrown away": lint refuses a catch that drops, ignores or replaces the error it caught
// (scripts/grit/keep-the-error.grit), and accepts the three ways code is allowed to handle one.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const biome = path.resolve('node_modules/@biomejs/biome/bin/biome');
const directories: string[] = [];

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Lints one file with only the guard's plugin, and returns the messages of the plugin errors. */
function guardMessages(source: string): string[] {
  const dir = mkdtempSync(path.join(tmpdir(), 'keep-the-error-'));
  directories.push(dir);
  copyFileSync('scripts/grit/keep-the-error.grit', path.join(dir, 'keep-the-error.grit'));
  writeFileSync(path.join(dir, 'biome.json'), JSON.stringify({ plugins: ['./keep-the-error.grit'] }));
  writeFileSync(path.join(dir, 'sample.ts'), source);
  const args = [biome, 'lint', '--reporter=json', 'sample.ts'];
  const run = spawnSync(process.execPath, args, { timeout: processTimeout, cwd: dir, encoding: 'utf8' });
  const report = JSON.parse(run.stdout) as { diagnostics: { category: string; message: string }[] };
  return report.diagnostics.filter((entry) => entry.category === 'plugin').map((entry) => entry.message);
}

describe('the guard refuses', () => {
  it.each([
    ['a catch with no name', 'try { f(); } catch { g(); }', 'must name the error'],
    ['a catch with no name and a finally', 'try { f(); } catch { g(); } finally { h(); }', 'must name the error'],
    ['a caught error that is never used', 'try { f(); } catch (e) { g(); }', 'never used'],
    ['an unused caught error with a finally', 'try { f(); } catch (e) { g(); } finally { h(); }', 'never used'],
    ['a new error thrown with no cause', "try { f(); } catch (e) { log(e); throw new Error('x'); }", 'as its cause'],
    ['a .catch that ignores the error', 'p.catch(() => undefined);', '.catch must name'],
    ['a function .catch that ignores the error', 'p.catch(function () { g(); });', '.catch must name'],
    ['a .catch that never uses its error', 'p.catch((e) => g());', 'never used'],
    ['a typed .catch that never uses its error', 'p.catch((error: unknown) => g());', 'never used'],
    ['a rejection handler that ignores the error', 'p.then(ok, () => undefined);', 'rejection handler'],
    ['a rejection handler that never uses its error', 'p.then(ok, (e) => g());', 'never used'],
    ['a function .catch that never uses its error', 'p.catch(function (e) { g(); });', 'never used'],
    ['a .catch handed noted itself', 'p.catch(noted);', 'what was being done'],
    ['an optional .catch that ignores the error', 'p?.catch(() => undefined);', '.catch must name'],
    ['an optional .catch that never uses its error', 'p?.catch((e) => g());', 'never used'],
    ['an optional rejection handler that ignores the error', 'p?.then(ok, () => undefined);', 'rejection handler'],
  ])('%s', (_name, source, message) => {
    const found = guardMessages(`${source}\n`);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(message);
  });
});

describe('the guard accepts', () => {
  it.each([
    ['a rethrow that keeps the cause', "try { f(); } catch (e) { throw new Error('x', { cause: e }); }"],
    ['chained()', "try { f(); } catch (e) { throw chained('x', e); }"],
    ['expected()', "try { f(); } catch (e) { expected(e, 'ENOENT'); }"],
    ['noted()', "try { f(); } catch (e) { noted(e, 'tidying'); }"],
    ['an error used inside a nested function', 'try { f(); } catch (e) { later(() => errorText(e)); }'],
    ['a typed .catch that rethrows its error', 'p.catch((error: unknown) => { throw error; });'],
    ['a rejection handler that uses its error', "p.then(ok, (e) => noted(e, 'tidying'));"],
    ['an optional .catch that uses its error', "p?.catch((e) => noted(e, 'tidying'));"],
    ['a .catch that uses its error', "p.catch((e) => noted(e, 'tidying'));"],
  ])('%s', (_name, source) => {
    expect(guardMessages(`${source}\n`)).toEqual([]);
  });
});
