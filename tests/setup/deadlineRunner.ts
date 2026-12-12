import path from 'node:path';
import {
  TestRunner, type RunnerTestCase, type RunnerTestFile, type RunnerTestSuite, type VitestTestRunner,
} from 'vitest';
import { bindTestChildOwner, takeChildOwnershipViolation } from '../processChildGuardOwner';
import { processTimeout } from '../deadlines';
import { hookMetadata, readTeardownDefault } from './deadlineHooks';
import { atProcessEntry, processSite, registerProcessSite } from './processLaunchContext';
import { processBudgetKeys } from './processDeadlines';
import allowances from './deadlineAllowances.json';
import processFiles from './processDeadlineFiles.json';

type Budgets = { testTimeout: number; hookTimeout: number };
type FileBudget = { allowed: Budgets; errors: string[] };
type Kind = 'test' | keyof typeof hookMetadata;
type Site = { kind: Kind; label: string; timeout: number; target: object };
type Allowance = { kind: Kind; timeout: number | 'processTimeout'; count: number; processReason?: string };
const processTestFiles = new Set(processFiles);
const byFile: Readonly<Record<string, readonly Allowance[]>> = allowances as Record<string, Allowance[]>;

function* sites(suite: RunnerTestSuite, name: string): Generator<Site> {
  const hooks = TestRunner.getSuiteHooks(suite);
  for (const kind of Object.keys(hookMetadata) as (keyof typeof hookMetadata)[]) {
    for (const [index, hook] of (hooks?.[kind] ?? []).entries()) {
      const label = `${name} > ${kind} #${index + 1}`;
      const timeout: unknown = Reflect.get(hook, hookMetadata[kind]);
      yield { kind, label, timeout: typeof timeout === 'number' ? timeout : Number.NaN, target: hook };
    }
  }
  for (const task of suite.tasks) {
    const label = `${name} > ${task.name}`;
    if (task.type === 'suite') yield* sites(task, label);
    else yield { kind: 'test', label, timeout: task.timeout, target: task };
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

export function deadlineCredits(name: string, processOnly = false) {
  const credits = (byFile[name] ?? []).filter((credit) => !processOnly || credit.processReason?.trim());
  const caps = new Map(credits.map(({ kind, timeout, count }) => {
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

function registerEntries(name: string, file: RunnerTestFile, allowed: Budgets) {
  const processFile = processTestFiles.has(name);
  const hasProcessCredit = deadlineCredits(name, true);
  for (const { target, ...site } of sites(file, name)) {
    const key = site.kind === 'test' ? 'testTimeout' : 'hookTimeout';
    const approved = processFile && allowed[key] === processTimeout && (
      site.timeout === processTimeout || (site.timeout > processTimeout && hasProcessCredit(site.kind, site.timeout))
    );
    registerProcessSite(target, { ...site, approved });
  }
}

export default class DeadlineRunner extends TestRunner {
  declare onTaskUpdate: VitestTestRunner['onTaskUpdate'];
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
    bindTestChildOwner();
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

  async runTask(task: RunnerTestCase) {
    const callback = TestRunner.getTestFn(task);
    if (!callback) throw new Error('Test function is not found. Did you add it using `setFn`?');
    await atProcessEntry(processSite(task), () => callback());
  }

  private reportOwnershipViolation(target: RunnerTestCase | RunnerTestSuite) {
    const error = takeChildOwnershipViolation();
    if (!error) return;
    target.result ??= { state: 'fail' };
    target.result.state = 'fail';
    target.result.errors ??= [];
    const diagnostic = { name: error.code, message: error.message, stack: error.stack };
    target.result.errors.push(diagnostic);
    // Vitest 5 prints test errors from completed attempts, not the task, when attempts exist.
    const attempt = target.type === 'test' ? target.result.attempts?.at(-1) : undefined;
    if (attempt) {
      attempt.state = 'fail';
      attempt.errors ??= [];
      attempt.errors.push(diagnostic);
    }
    return target.result;
  }

  override onAfterRunTask(task: Parameters<TestRunner['onAfterRunTask']>[0]) {
    if (task.type === 'test') this.reportOwnershipViolation(task);
    super.onAfterRunTask(task);
  }

  override async onAfterRunSuite(suite: RunnerTestSuite) {
    await super.onAfterRunSuite(suite);
    this.reportOwnershipViolation(suite);
  }

  override async onAfterRunFiles(files: RunnerTestFile[]) {
    const file = files.length === 1 ? files[0] : undefined;
    const result = file && this.reportOwnershipViolation(file);
    // The suite's final update may already have been sent by the time this hook runs.
    if (file && result) await this.onTaskUpdate?.([[file.id, result, file.meta]], []);
    super.onAfterRunFiles(files);
  }

  onCollected(files: RunnerTestFile[]) {
    for (const file of files) {
      this.reportOwnershipViolation(file);
      const name = this.relativeName(file.filepath);
      const budget = this.fileBudget.get(file.filepath);
      const allowed = budget?.allowed ?? this.baseline;
      const errors = [...budget?.errors ?? [], ...violations(name, file, this.baseline, allowed)];
      if (errors.length === 0) {
        registerEntries(name, file, allowed);
        continue;
      }
      file.result = {
        state: 'fail',
        errors: [...file.result?.errors ?? [], { name: 'DeadlineError', message: errors.join('\n') }],
      };
    }
  }
}
