import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Reporter, TestModule } from 'vitest/node';

export class RunningTestFiles implements Reporter {
  private readonly files = new Set<string>();

  constructor(private readonly outputFile: string) {}

  onTestRunStart(): void {
    this.files.clear();
    mkdirSync(path.dirname(this.outputFile), { recursive: true });
    this.writeSnapshot();
  }

  // The worker sends this before loading the test file, so a hang during import is recorded too.
  onTestModuleQueued({ relativeModuleId }: Pick<TestModule, 'relativeModuleId'>): void {
    this.files.add(relativeModuleId);
    this.writeSnapshot();
  }

  onTestModuleEnd({ relativeModuleId }: Pick<TestModule, 'relativeModuleId'>): void {
    this.files.delete(relativeModuleId);
    this.writeSnapshot();
  }

  private writeSnapshot(): void {
    const temporaryFile = `${this.outputFile}.tmp`;
    const snapshot = [...this.files].map((file) => `${file}\n`).join('');
    // Keep a complete snapshot available if the run is interrupted during a write.
    writeFileSync(temporaryFile, snapshot);
    renameSync(temporaryFile, this.outputFile);
  }
}
