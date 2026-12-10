import path from 'node:path';
import { TestRunner, type RunnerTestFile, type RunnerTestSuite } from 'vitest';
import { processTimeout } from '../deadlines';
import { readTeardownDefault, teardownTimeout } from './deadlineHooks';
import { processBudgetKeys } from './processDeadlines';
import allowances from './deadlineAllowances.json';
import processFiles from './processDeadlineFiles.json';

type Budgets = { testTimeout: number; hookTimeout: number };
type FileBudget = { allowed: Budgets; errors: string[] };
type Kind = 'test' | keyof typeof hookMetadata;
type Site = { kind: Kind; label: string; timeout: number };
type Allowance = { kind: Kind; timeout: number | 'processTimeout'; count: number };
const processTestFiles = new Set(processFiles);
const byFile: Readonly<Record<string, readonly Allowance[]>> = allowances as Record<string, Allowance[]>;

// Vitest exposes before/around metadata. The import facade marks teardown deadlines.
const cleanupTimeout = Symbol.for('VITEST_CLEANUP_TIMEOUT');
const aroundTimeout = Symbol.for('VITEST_AROUND_TIMEOUT');
const hookMetadata = {
  afterAll: teardownTimeout, afterEach: teardownTimeout,
  beforeAll: cleanupTimeout, beforeEach: cleanupTimeout, aroundAll: aroundTimeout, aroundEach: aroundTimeout,
} as const;

function* sites(suite: RunnerTestSuite, name: string): Generator<Site> {
  const hooks = TestRunner.getSuiteHooks(suite);
  for (const kind of Object.keys(hookMetadata) as (keyof typeof hookMetadata)[]) {
    for (const [index, hook] of (hooks?.[kind] ?? []).entries()) {
      const label = `${name} > ${kind} #${index + 1}`;
      const timeout: unknown = Reflect.get(hook, hookMetadata[kind]);
      yield { kind, label, timeout: typeof timeout === 'number' ? timeout : Number.NaN };
    }
  }
  for (const task of suite.tasks) {
    const label = `${name} > ${task.name}`;
    if (task.type === 'suite') yield* sites(task, label);
    else yield { kind: 'test', label, timeout: task.timeout };
  }
}

function fileBudgets(
  name: string, baseline: Budgets, before: Budgets, after: Budgets, shared: readonly (keyof Budgets)[],
): FileBudget {
  const allowed = { ...baseline };
  const errors: string[] = [];
  for (const key of ['testTimeout', 'hookTimeout'] as const) {
    if (after[key] === baseline[key]) continue;
    const sharedBudget = shared.includes(key) && processTestFiles.has(name);
    if (sharedBudget && before[key] === baseline[key] && after[key] === processTimeout) {
      allowed[key] = processTimeout;
    } else {
      errors.push(`${name}: unauthorized file-scope ${key} ${after[key]} ms`);
    }
  }
  return { allowed, errors };
}

export function deadlineCredits(name: string) {
  const caps = new Map((byFile[name] ?? []).map(({ kind, timeout, count }) => {
    const milliseconds = timeout === 'processTimeout' ? processTimeout : timeout;
    return [`${kind}:${milliseconds}`, count];
  }));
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
      ? `${label}: Vitest deadline metadata is missing`
      : `${label}: ${budget} timeout ${timeout} ms; expected ${allowed[key]} ms`);
  }
  return errors;
}

export default class DeadlineRunner extends TestRunner {
  private baseline = this.budgets();
  private readonly fileBudget = new Map<string, FileBudget>();

  private budgets(): Budgets {
    const { testTimeout, hookTimeout } = this.config;
    return { testTimeout, hookTimeout };
  }

  private relativeName(filepath: string): string {
    return path.relative(this.config.root, filepath).split(path.sep).join('/');
  }

  onBeforeCollect() {
    this.baseline = this.budgets();
    this.fileBudget.clear();
  }

  override onCollectStart(file: RunnerTestFile) {
    super.onCollectStart(file);
    readTeardownDefault(() => this.config.hookTimeout);
  }

  override async importFile(filepath: string, source: Parameters<TestRunner['importFile']>[1]) {
    const before = this.budgets();
    const config: Budgets & { [processBudgetKeys]?: (keyof Budgets)[] } = this.config;
    const loaded = await super.importFile(filepath, source);
    if (source === 'collect') {
      const shared = config[processBudgetKeys] ?? [];
      delete config[processBudgetKeys];
      const budget = fileBudgets(this.relativeName(filepath), this.baseline, before, this.budgets(), shared);
      this.fileBudget.set(filepath, budget);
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
      const budget = this.fileBudget.get(file.filepath);
      const errors = [
        ...budget?.errors ?? [],
        ...violations(this.relativeName(file.filepath), file, this.baseline, budget?.allowed ?? this.baseline),
      ];
      if (errors.length === 0) continue;
      file.result = {
        state: 'fail',
        errors: [...file.result?.errors ?? [], { name: 'DeadlineError', message: errors.join('\n') }],
      };
    }
  }
}
