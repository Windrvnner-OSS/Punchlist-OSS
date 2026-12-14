import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import type { Store } from '../../src/app/store';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { run } from '../../src/cli/main';
import { POSITIONALS } from '../../src/cli/positionals';
import { ok } from '../../src/domain/result';
import type { CallLogEntry } from '../../src/ports/calls';

/** Run the calls CLI against the supplied store and return the JSON rows it printed. */
export async function runCalls(store: Store, flags: string[]): Promise<CallLogEntry[]> {
  const home = mkdtempSync(path.join(tmpdir(), 'punchlist-calls-'));
  const catalog = createCatalogSession(store);
  const stdout = new PassThrough();
  let out = '';
  stdout.on('data', (chunk) => { out += String(chunk); });
  try {
    const exit = await run({
      argv: ['calls', ...flags, '--format', 'json'],
      home, rows: TYPED_NAMES, descriptions: catalog.describe(), positionals: POSITIONALS,
      pageSize: 25, io: { stdin: new PassThrough(), stdout, stderr: stdout },
      connect: async () => ok({
        dispatch: catalog.dispatch,
        stageFile: async () => { throw new Error('No files expected'); },
        confirm: async () => { throw new Error('No confirmation expected'); },
      }),
    });
    expect(exit, out).toBe(0);
    return JSON.parse(out).data.entries;
  } finally {
    catalog.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}
