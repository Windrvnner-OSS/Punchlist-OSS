import path from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { shardOf } from './browser-shard.mjs';
import fileTimes from '../tests/unit-times.json' with { type: 'json' };

const measured: Record<string, number> = fileTimes.files;

/** Group the files Vitest discovered by measured duration, using the same split as the browser gate. */
export class TimedShards extends BaseSequencer {
  async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    const byName = new Map(files.map((file) => [path.relative(root, file.moduleId).split(path.sep).join('/'), file]));
    const times = Object.fromEntries(Array.from(byName.keys(), (name) => [name, measured[name] ?? fileTimes.medianMs]));
    const names = shardOf([...byName.keys()], shard.index, shard.count, times);
    return names.map((name) => byName.get(name)!);
  }
}
