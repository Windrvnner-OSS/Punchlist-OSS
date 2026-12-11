import { expectOk } from '../expectOk';
import { LogRepository, type Folder } from '../../src/backend/logRepository';
import type { Result } from '../../src/domain/result';
import type { Repository } from '../../src/ports';
import { MemoryJournal } from '../adapters/memoryJournal';

export class Mem extends MemoryJournal implements Folder {
  files = new Map<string, string>();
  refuse = 0;
  reads: string[] = [];

  list() {
    return [...this.files.keys()];
  }

  size(name: string) {
    const text = this.files.get(name);
    return text == null ? -1 : Buffer.byteLength(text);
  }

  read(name: string) {
    this.reads.push(name);
    return this.files.get(name) ?? null;
  }

  append(name: string, text: string) {
    if (this.refuse && !--this.refuse) {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    }
    this.files.set(name, (this.files.get(name) ?? '') + text);
  }

  write(name: string, text: string) {
    this.files.set(name, text);
  }

  // Changes to the in-memory file text stand in for changes to disk modification times.
  modifiedAt(name: string) {
    let hash = 0;
    for (const char of this.files.get(name) ?? '') hash = (hash * 31 + char.charCodeAt(0)) | 0;
    return hash;
  }
}

let tick = 0;
export const clock = () => new Date(Date.UTC(2026, 10, 10, 9, 0, 0, tick++)).toISOString();

export function pc(label: string, user: string, shared = new Mem(), local = new Mem(), segmentBytes?: number) {
  let sequence = 0;
  const repo = new LogRepository({
    shared, local, label, user: () => user, clock, segmentBytes,
    newId: () => `${label.replace(/\W/g, '').toLowerCase()}${sequence++ || ''}`,
  });
  return { repo, shared, local };
}

export function val<Value>(result: Result<Value>): Value {
  expectOk(result);
  return result.value;
}

export const q = (id: string, text: string, number = 1) => ({
  kind: 'question' as const, id, data: { id, dealId: 'd1', text, number },
});

function copyAll(from: Mem, to: Mem) {
  for (const [name, text] of from.files) to.files.set(name, text);
}

function copyOwn(from: ReturnType<typeof pc>, to: Mem) {
  for (const [name, text] of from.shared.files) {
    if (name.includes(from.repo.id)) to.files.set(name, text);
  }
}

export async function texts(repo: Repository, id: string) {
  const record = val(await repo.get('question', id));
  if (!record) return [];
  if (record.conflict) {
    return record.conflict.map((version) => version.deleted ? '<deleted>' : (version.data as { text: string }).text);
  }
  return [(record.envelope.data as { text: string }).text];
}

// The laptop's edit reaches the office before the home edit it was based on.
export async function relay(laptop: (computer: ReturnType<typeof pc>) => Promise<void>) {
  const A = pc('Office', 'adoe');
  const home = pc('Home', 'sroe');
  const travelling = pc('Laptop', 'pdoe');
  val(await A.repo.transaction({
    writes: [{ ...q('q1', 'one'), expectedRev: null }],
    index: { dealId: 'd1', add: [{ kind: 'question', id: 'q1' }] },
  }));
  copyAll(A.shared, home.shared);
  val(await home.repo.sync());
  val(await home.repo.transaction({ writes: [{ ...q('q1', 'edited at home'), expectedRev: 1 }] }));
  copyAll(A.shared, travelling.shared);
  copyAll(home.shared, travelling.shared);
  val(await travelling.repo.sync());
  await laptop(travelling);
  copyOwn(travelling, A.shared);
  val(await A.repo.sync());
  return {
    A,
    release: async () => {
      copyOwn(home, A.shared);
      return val(await A.repo.sync());
    },
  };
}

export async function laptopEdits(laptop: ReturnType<typeof pc>) {
  val(await laptop.repo.transaction({ writes: [{ ...q('q1', 'edited again on the laptop'), expectedRev: 2 }] }));
}
