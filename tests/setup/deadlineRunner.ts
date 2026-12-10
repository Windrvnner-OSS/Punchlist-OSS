import path from 'node:path';
import { TestRunner, type RunnerTestFile, type RunnerTestSuite } from 'vitest';
import { processTimeout } from '../deadlines';
import allowances from './deadlineAllowances.json';

type Budgets = { testTimeout: number; hookTimeout: number };
type Kind = 'test' | 'beforeAll' | 'beforeEach';
type Site = { kind: Kind; label: string; timeout: number };
type Allowance = { kind: Kind; timeout: number; count: number };
const byFile: Readonly<Record<string, readonly Allowance[]>> = allowances as Record<string, Allowance[]>;

// Vitest does not expose the before-hook deadline separately from this cleanup metadata.
const cleanupTimeout = Symbol.for('VITEST_CLEANUP_TIMEOUT');

function* sites(suite: RunnerTestSuite, name: string): Generator<Site> {
  const hooks = TestRunner.getSuiteHooks(suite);
  for (const kind of ['beforeAll', 'beforeEach'] as const) {
    for (const [index, hook] of (hooks?.[kind] ?? []).entries()) {
      const label = `${name} > ${kind} #${index + 1}`;
      const timeout: unknown = Reflect.get(hook, cleanupTimeout);
      yield { kind, label, timeout: typeof timeout === 'number' ? timeout : Number.NaN };
    }
  }
  for (const task of suite.tasks) {
    const label = `${name} > ${task.name}`;
    if (task.type === 'suite') yield* sites(task, label);
    else yield { kind: 'test', label, timeout: task.timeout };
  }
}

function fileBudgets(baseline: Budgets, before: Budgets, after: Budgets): Budgets {
  const allowed = (key: keyof Budgets) =>
    before[key] === baseline[key] && after[key] === processTimeout ? processTimeout : baseline[key];
  return { testTimeout: allowed('testTimeout'), hookTimeout: allowed('hookTimeout') };
}

export function deadlineCredits(name: string) {
  const caps = new Map((byFile[name] ?? []).map(({ kind, timeout, count }) => [`${kind}:${timeout}`, count]));
  return (kind: Kind, timeout: number) => {
    const slot = `${kind}:${timeout}`;
    const left = caps.get(slot) ?? 0;
    if (left <= 0) return false;
    caps.set(slot, left - 1);
    return true;
  };
}

function violations(name: string, file: RunnerTestFile, baseline: Budgets, allowed: Budgets) {
  const hasCredit = deadlineCredits(name);
  const errors: string[] = [];
  for (const { kind, label, timeout } of sites(file, name)) {
    const key = kind === 'test' ? 'testTimeout' : 'hookTimeout';
    if (timeout === baseline[key] || timeout === allowed[key]) continue;
    if (hasCredit(kind, timeout)) continue;
    const budget = kind === 'test' ? 'test' : 'hook';
    errors.push(Number.isNaN(timeout)
      ? `${label}: Vitest before-hook metadata is missing (VITEST_CLEANUP_TIMEOUT)`
      : `${label}: ${budget} timeout ${timeout} ms; expected ${allowed[key]} ms`);
  }
  return errors;
}

export default class DeadlineRunner extends TestRunner {
  private baseline = this.budgets();
  private readonly fileBudget = new Map<string, Budgets>();

  private budgets(): Budgets {
    const { testTimeout, hookTimeout } = this.config;
    return { testTimeout, hookTimeout };
  }

  onBeforeCollect() {
    this.baseline = this.budgets();
    this.fileBudget.clear();
  }

  override async importFile(filepath: string, source: Parameters<TestRunner['importFile']>[1]) {
    const before = this.budgets();
    const loaded = await super.importFile(filepath, source);
    if (source === 'collect') {
      this.fileBudget.set(filepath, fileBudgets(this.baseline, before, this.budgets()));
      // Mixed files declare their existing explicit process budgets at the end of the module.
      // Their suite callbacks collect later and keep the file's original defaults.
      if ((loaded as { keepDefaultDeadlines?: boolean } | undefined)?.keepDefaultDeadlines === true) {
        Object.assign(this.config, before);
      }
    }
    return loaded;
  }

  onCollected(files: RunnerTestFile[]) {
    for (const file of files) {
      const name = path.relative(this.config.root, file.filepath).split(path.sep).join('/');
      const errors = violations(name, file, this.baseline, this.fileBudget.get(file.filepath) ?? this.baseline);
      if (errors.length === 0) continue;
      file.result = {
        state: 'fail',
        errors: [...file.result?.errors ?? [], { name: 'DeadlineError', message: errors.join('\n') }],
      };
    }
  }
}
