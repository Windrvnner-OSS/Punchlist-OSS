// @vitest-environment node
// A build before the Q&A log update's operation ID (#1739) must not rewrite a deal that carries it: its write would
// drop the ID, and this build would then refuse to read the deal. The schema gate keeps it off those deals only.
import { describe, it, expect, vi } from 'vitest';
import { LogRepository, type Folder } from '../../src/backend/logRepository';
import { schemaOf } from '../../src/domain/model';

const build = vi.hoisted(() => ({ schema: 4 }));
vi.mock('../../src/domain/model', async (original) => ({
  ...(await original<typeof import('../../src/domain/model')>()),
  get CURRENT_SCHEMA() { return build.schema; },
}));

class Memory implements Folder {
  files = new Map<string, string>();
  list() { return [...this.files.keys()]; }
  size(name: string) { const text = this.files.get(name); return text == null ? -1 : Buffer.byteLength(text); }
  read(name: string) { return this.files.get(name) ?? null; }
  append(name: string, text: string) { this.files.set(name, (this.files.get(name) ?? '') + text); }
  write(name: string, text: string) { this.files.set(name, text); }
}

const stamp = '2026-12-06T09:00:00.000Z';
const last = { at: stamp, by: 'pc', version: 'op_1', count: 2 };
const log = { questionId: 'q_1', last };
const deal = (qaLogs: unknown[]) => ({ id: 'd1', name: 'Atlas', qaLogs });
const newer = 'This was last changed on a newer version of Punchlist. Update this PC to change it.';

function repository(shared: Memory, label: string) {
  let counter = 0;
  return new LogRepository({
    shared, local: new Memory(), label, user: () => label, clock: () => stamp, newId: () => `${label}${counter++}`,
  });
}
const write = (data: { id: string }, expectedRev: number | null) => ({ kind: 'deal' as const, id: data.id, data, expectedRev });

describe('the Q&A log update ID schema gate (#1739)', () => {
  it('marks a deal with an update ID above the schema an older build holds', () => {
    expect(schemaOf('deal', deal([log]))).toBe(4);
    expect(schemaOf('deal', deal([]))).toBe(1);
    expect(schemaOf('deal', deal([{ questionId: 'q_1' }]))).toBe(1);
    expect(schemaOf('op', { inverse: { deal: deal([log]) } })).toBe(4);
  });

  it('keeps an older build from rewriting such a deal', async () => {
    const shared = new Memory();
    build.schema = 4;
    const writer = repository(shared, 'new');
    expect((await writer.transaction({ writes: [write(deal([log]), null)] })).ok).toBe(true);
    build.schema = 3;
    const older = repository(shared, 'old');
    await older.sync();
    const edit = await older.transaction({ writes: [write(deal([{ questionId: 'q_1', last: { at: stamp } }]), 1)] });
    expect(!edit.ok && edit.error).toEqual({ kind: 'rejected', message: newer });
  });
});
