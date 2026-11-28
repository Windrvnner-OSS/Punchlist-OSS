import path from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { shardOf } from './browser-shard.mjs';
import fileTimes from '../tests/unit-times.json' with { type: 'json' };

/** Group the files Vitest discovered by measured duration, using the same split as the browser gate. */
export class TimedShards extends BaseSequencer {
  async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    const byName = new Map(files.map((file) => [path.relative(root, file.moduleId).split(path.sep).join('/'), file]));
    const names = shardOf([...byName.keys()], shard.index, shard.count, fileTimes);
    return names.map((name) => byName.get(name)!);
  }
}
