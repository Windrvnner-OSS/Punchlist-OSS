import type { FailureLine, FailureLog } from '../../src/ports';
import { ok, type Result } from '../../src/domain/result';

/** An in-memory failure log; set `refuse` to make it fail to keep a line. */
export class MemoryFailures implements FailureLog {
  lines: FailureLine[] = [];
  refuse: Result<void> | null = null;
  record(line: FailureLine): Result<void> {
    if (this.refuse) return this.refuse;
    this.lines.push(line);
    return ok(undefined);
  }
  read() { return [...this.lines]; }
}
