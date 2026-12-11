import { processDeadlines } from '../setup/processDeadlines';
import { runChild } from '../processChild';
// @vitest-environment node
import { processTimeout } from '../deadlines';
// The guard behind "No error is thrown away": lint refuses a catch that drops, ignores or replaces the error it caught
// (scripts/grit/keep-the-error.grit), and accepts the three ways code is allowed to handle one.
import { runSync } from '../processChild';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error The ratchet also runs as a standalone Node script.
import { renderAllowanceProblems as checkRenderAllowance } from '../../scripts/check-render-error-allowance.mjs';

const sync = ((file: string, args: string[], options: object) =>
  runSync(file, args, { ...options, timeout: processTimeout })) as typeof import('node:child_process').spawnSync;
const renderAllowanceProblems = (...args: Parameters<typeof checkRenderAllowance>) =>
  checkRenderAllowance(args[0], args[1], args[2], sync);

const biome = path.resolve('node_modules/@biomejs/biome/bin/biome');
const directories: string[] = [];

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Lints one file with only the guard's plugin, and returns the messages of the plugin errors. */
vi.setConfig(processDeadlines('testTimeout'));

function guardMessages(source: string): string[] {
  const dir = mkdtempSync(path.join(tmpdir(), 'keep-the-error-'));
  directories.push(dir);
  copyFileSync('scripts/grit/keep-the-error.grit', path.join(dir, 'keep-the-error.grit'));
  writeFileSync(path.join(dir, 'biome.json'), JSON.stringify({ plugins: ['./keep-the-error.grit'] }));
  writeFileSync(path.join(dir, 'sample.ts'), source);
  const args = [biome, 'lint', '--reporter=json', 'sample.ts'];
  const run = runSync(process.execPath, args, { timeout: processTimeout, cwd: dir, encoding: 'utf8' });
  if (!run.stdout) throw new Error(run.stderr, { cause: run.error });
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

/** Exercise the repository overrides, including the catch guard in exempt files. */
async function renderGuardMessages(source: string, file = 'src/sample.ts'): Promise<string[]> {
  const dir = mkdtempSync(path.join(tmpdir(), 'render-the-error-'));
  directories.push(dir);
  cpSync('scripts/grit', path.join(dir, 'scripts/grit'), { recursive: true });
  const config = JSON.parse(readFileSync('biome.json', 'utf8'));
  writeFileSync(path.join(dir, 'biome.json'), JSON.stringify({ ...config, vcs: { enabled: false } }));
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), source);
  const args = [biome, 'lint', '--reporter=json', file];
  const run = await runChild({
    name: 'the error renderer lint fixture', file: process.execPath, args,
    options: { cwd: dir },
  });
  if (!run.stdout) throw new Error(`The lint fixture exited with ${run.code ?? run.signal}: ${run.stderr}`);
  const report = JSON.parse(run.stdout) as { diagnostics: { category: string; message: string }[] };
  return report.diagnostics.filter((entry) => entry.category === 'plugin').map((entry) => entry.message);
}

describe('the renderer guard', () => {
  it.each([
    'r.error.message;',
    'r.error.cause;',
    'r.error?.message;',
    'r?.error.cause;',
    'r.error["message"];',
    'r["error"]?.["cause"];',
    'const { error: { message, cause } } = r;',
    'const { error: { kind = {}, message } } = r;',
    'const { "error" /* comment */: { message: summary } } = r;',
    'import { errorChainText } from "./result";',
    'import { errorChainTextWithModel as render } from "./result";',
    'export { errorChainText as render } from "./result";',
    'result.errorChainTextWithModel(r);',
  ])('flags %s', async (source) => {
    expect(await renderGuardMessages(source)).toEqual(expect.arrayContaining([expect.stringContaining('diagnostic')]));
  });

  it('allows checked rendering and a decoded SDK field', async () => {
    expect(await renderGuardMessages(`
      errorText(e);
      failureText(r.error);
      failureParts(r.error);
      resultError(r.error);
      const refusal = envelope.error;
      log(refusal?.message);
      const { error: { kind = "message", reason: { message } } } = r;
    `)).toEqual([]);
  });

  it.each(['src/sample.ts', 'src/domain/result.ts', 'tests/sample.test.ts'])(
    'keeps the catch guard active in %s',
    async (file) => {
      expect(await renderGuardMessages('try { f(); } catch { g(); }', file))
        .toEqual([expect.stringContaining('must name the error')]);
    },
  );

  it.each(['src/domain/result.ts', 'tests/sample.test.ts'])('does not guard raw reads in %s', async (file) => {
    expect(await renderGuardMessages('r.error.message;', file)).toEqual([]);
  });
});

describe('the render allowance ratchet', () => {
  const file = 'src/sample.ts';
  const marker = '// biome-ignore lint/plugin: render-error allowance, area PR 7';
  const entry = { file, kind: 'render', line: 'r.error.message', count: 1, area: 7 };
  const files = (source: string) => new Map([[file, source]]);

  it('tracks the same span after a supplementary Unicode character', () => {
    const source = `${marker}\n"🧪"; r.error.message;\n`;
    expect(renderAllowanceProblems(files(source), [entry], [entry])).toEqual([]);
  });

  it('lets the allowance shrink when the raw read is removed', () => {
    expect(renderAllowanceProblems(files('failureText(r.error);'), [], [entry])).toEqual([]);
  });

  it('rejects an allowance left behind after its read is removed', () => {
    expect(renderAllowanceProblems(files(`${marker}\nfailureText(r.error);\n`), [entry], [entry]))
      .toEqual(expect.arrayContaining([expect.stringContaining('stale')]));
  });

  it('rejects same-count substitutions in source or in the manifest', () => {
    const next = files(`${marker}\nr.error.cause;\n`);
    expect(renderAllowanceProblems(next, [entry], [entry])).not.toEqual([]);
    expect(renderAllowanceProblems(next, [{ ...entry, line: 'r.error.cause' }], [entry])).not.toEqual([]);
  });

  it('rejects another occurrence of an already allowed read', () => {
    const next = files(`${marker}\nr.error.message;\n${marker}\nr.error.message;\n`);
    expect(renderAllowanceProblems(next, [entry], [entry]))
      .toEqual(expect.arrayContaining([expect.stringContaining('count')]));
  });

  it('does not let a render marker suppress a bad catch on the same line', () => {
    const source = `${marker}\nlog(r.error.message, p.catch(() => g()));\n`;
    expect(renderAllowanceProblems(files(source), [entry], [entry]))
      .toEqual(expect.arrayContaining([expect.stringContaining('catch must name')]));
  });

  it('rejects a new suppressed read without a registered marker', () => {
    const next = files('// biome-ignore lint/plugin: temporary\nr.error.message;\n');
    expect(renderAllowanceProblems(next, [], [entry]))
      .toEqual(expect.arrayContaining([expect.stringContaining('unregistered')]));
  });
});
