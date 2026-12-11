import { diligenceQuestions } from './dealList';
import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expectOk } from '../expectOk';
import { describe, expect, it, vi } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { errorText } from '../../src/domain/result';
import { LocalChanges } from '../../src/backend/localChanges';
import { COPIED, LogRepository } from '../../src/backend/logRepository';
import { isLine, type Line } from '../../src/backend/changeLines';
import * as hashing from '../../src/domain/sha256';
import { sha256 } from '../../src/domain/sha256';
import { Question } from '../../src/domain/model';
import { Mem, quota, refuse } from '../adapters/memRepo';

vi.setConfig(processDeadlines('testTimeout'));

vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  return { ...actual, hash: vi.fn(actual.hash) };
});

const dealId = 'd_00000000000000000000000001';
const file = `changes-office-${dealId}-0001.jsonl`;
const sidecar = 'pending-changes-office.json';
const at = '2026-11-19T09:00:00.000Z';
const wording = diligenceQuestions();

function recordLine(seq: number, pc = 'office', count = 1): Line {
  const recs = Array.from({ length: count }, (_, index) => {
    const id = `q_${String(index + 1).padStart(26, '0')}`;
    const data = Question.parse({
      id, dealId, rev: 0, createdAt: at, updatedAt: at, n: index + 1,
      text: count === 1 ? `Counsel’s note: "${wording[seq - 1]}"` : wording[index],
    });
    return { kind: 'question' as const, id, ver: `${pc}.${seq}.${index}`, base: [], data, schema: 1 };
  });
  return {
    v: 1, schema: 1, pc, seq, at, by: 'adoe', from: 'Office', recs,
    audit: recs.map(({ id, data }) => ({
      at, actor: 'adoe', kind: 'created', opId: 'op_00000000000000000000000001', recordId: id, dealId, text: data.text,
    })),
  };
}

const raw = JSON.stringify(recordLine(7));

function sizedLine(seq: number, length: number, count = 1): string {
  const line = recordLine(seq, 'office', count);
  const question = line.recs[0].data as Question;
  question.response += 'x'.repeat(length - JSON.stringify(line).length);
  return JSON.stringify(line);
}

/** Web Storage's measured character limit, applied to the entire area rather than each file (#503). */
class Limited extends Mem {
  write(name: string, text: string): void {
    const size = [...this.files].reduce((sum, [key, value]) => sum + (key === name ? 0 : value.length), text.length);
    if (size > 5_242_880) throw quota();
    super.write(name, text);
  }

  append(name: string, text: string): void { this.write(name, (this.read(name) ?? '') + text); }
}

describe('compact pending ownership (#503)', () => {
  it('hashes the transaction line once when both copies acknowledge the write', async () => {
    const local = new Mem();
    const repo = new LogRepository({
      local,
      shared: new Mem(),
      label: 'Office',
      user: () => 'office',
      newId: () => 'office',
    });
    const { id, data } = recordLine(7).recs[0];
    const hash = vi.spyOn(hashing, 'sha256');
    try {
      expectOk(await repo.transaction({ writes: [{ kind: 'question', id, data, expectedRev: null }] }));
      expect(hash).toHaveBeenCalledTimes(1);
      expect(local.read(sidecar)).toBe('[]');
    } finally {
      await repo.close();
    }
  });

  it('verifies the bytes of a pending line when recovering after a restart', () => {
    const local = new Mem();
    const changes = new LocalChanges(local, 'office');
    changes.append(file, raw + '\n');
    const restarted = new LocalChanges(local, 'office');
    const copied = JSON.stringify({ ...recordLine(7), by: 'different' });
    expect(() => restarted.confirm(copied)).toThrow('Pending change ownership could not be read');
    expect(restarted.sharedIsPending(copied)).toBe(false);
    expect(restarted.hasPending).toBe(true);
    expect(restarted.confirm(raw)).toBe(true);
    expect(restarted.hasPending).toBe(false);
  });

  it('returns only the receipt file for the requested operation (#565)', () => {
    const local = new Mem();
    const old = JSON.stringify({ proof: 1, pc: 'office', seq: 5, sha256: sha256(raw) });
    const oldFile = 'changes-office-old-0001.jsonl';
    local.write(sidecar, JSON.stringify([{ file: oldFile, text: old }]));
    const changes = new LocalChanges(local, 'office');
    changes.append(file, JSON.stringify({ ...recordLine(9), op: 'saved-action' }) + '\n');
    const restarted = new LocalChanges(local, 'office');
    expect(restarted.pendingFiles('saved-action')).toEqual(new Set([file]));
    expect(restarted.pendingFiles('different-action')).toEqual(new Set());
  });

  it('keeps the measured large append within the same area and confirms it only from shared evidence', () => {
    const local = new Limited();
    local.write('changes-office-d0-0001.jsonl', sizedLine(6, 1_608_453) + '\n');
    local.write('changes-office-_-0001.jsonl', sizedLine(5, 232_577) + '\n');
    const line = sizedLine(7, 1_608_453, 2000);
    expect(line.length + 1).toBe(1_608_454);
    expect(isLine(JSON.parse(line))).toBe(true);
    expect(JSON.parse(line).recs).toHaveLength(2000);
    const legacySize = JSON.stringify([{ file, text: line + '\n' }]).length;
    const committedSize = [...local.files.values()].reduce((sum, value) => sum + value.length, line.length + 1);
    expect(committedSize + legacySize).toBeGreaterThan(5_242_880);
    const changes = new LocalChanges(local, 'office');
    changes.append(file, line + '\n');
    const pending = local.read(sidecar)!;
    expect(pending.length).toBeLessThan(300);
    expect(local.read(file)).toBe(line + '\n');
    expect(changes.ownLines('office')).not.toContain(line);
    const restarted = new LocalChanges(local, 'office');
    expect(restarted.seq).toBe(7);
    expect(restarted.ownLines('office')).not.toContain(line);
    const shared = new Mem();
    restarted.heal(shared, file);
    expect(shared.read(file)).toBeNull();
    shared.write(file, line + '\n');
    expect(restarted.confirm(shared.read(file)!.slice(0, -1))).toBe(true);
    expect(local.read(sidecar)).toBe('[]');
    expect(new LocalChanges(local, 'office').ownLines('office')).toContain(line);
  });

  for (const owner of ['office', 'previous']) for (const copied of ['none', 'partial', 'whole']) {
    it(`refuses ${owner}'s legacy payload with ${copied} local bytes without replaying it (#1119)`, () => {
      const local = new Mem();
      const name = `pending-changes-${owner}.json`;
      const ownFile = `changes-${owner}-${dealId}-0001.jsonl`;
      const line = JSON.stringify(recordLine(7, owner));
      const legacy = JSON.stringify([{ file: ownFile, text: line + '\n' }]);
      local.write(name, legacy);
      if (copied !== 'none') local.write(ownFile, copied === 'whole' ? line + '\n' : line.slice(0, 30));
      const before = local.read(ownFile);
      expect(() => new LocalChanges(local, 'office')).toThrow('Pending change ownership could not be read');
      expect(local.read(name)).toBe(legacy);
      expect(local.read(ownFile)).toBe(before);
    });
  }

  it('never heals or confirms a same-identity line whose compact digest disagrees', () => {
    const local = new Mem();
    const proof = JSON.stringify({ proof: 1, pc: 'office', seq: 7, sha256: '0'.repeat(64) });
    const pending = JSON.stringify([{ file, text: proof }]);
    local.write(sidecar, pending);
    local.write(file, raw + '\n');
    const changes = new LocalChanges(local, 'office');
    expect(() => changes.ownLines('office')).toThrow('Pending change ownership could not be read');
    const shared = new Mem();
    expect(() => changes.heal(shared, file, true)).toThrow('Pending change ownership could not be read');
    expect(shared.read(file)).toBeNull();
    expect(() => changes.confirm(raw)).toThrow('Pending change ownership could not be read');
    expect(local.read(sidecar)).toBe(pending);
  });

  it('refuses startup rather than healing or reusing a sequence when the same-identity proof disagrees', () => {
    const shared = new Mem();
    const local = new Mem();
    const options = { local, shared, label: 'Office', user: () => 'adoe', newId: () => 'office' };
    const first = new LogRepository(options);
    expect(first.id).toBe('office');
    const proof = JSON.stringify({ proof: 1, pc: 'office', seq: 7, sha256: '0'.repeat(64) });
    const pending = JSON.stringify([{ file, text: proof }]);
    local.write(sidecar, pending);
    local.write(file, raw + '\n' + JSON.stringify(recordLine(8)) + '\n');
    expect(() => new LogRepository(options)).toThrow('Pending change ownership could not be read');
    expect(shared.list()).toEqual([]);
    expect(local.read(sidecar)).toBe(pending);
  });

  it('rejects conflicting identity proofs and unknown proof versions before touching canonical data', () => {
    const local = new Mem();
    const proof = { proof: 1, pc: 'office', seq: 7, sha256: sha256(raw) };
    const entry = { file, text: JSON.stringify(proof) };
    local.write(sidecar, JSON.stringify([entry, { file, text: JSON.stringify({ ...proof, sha256: '0'.repeat(64) }) }]));
    expect(() => new LocalChanges(local, 'office')).toThrow('Pending change ownership could not be read');
    local.write(sidecar, JSON.stringify([{ file, text: JSON.stringify({ ...proof, proof: 2 }) }]));
    expect(() => new LocalChanges(local, 'office')).toThrow('Pending change ownership could not be read');
    expect(local.read(file)).toBeNull();
  });
});

describe('a copied install reusing a pending sequence (#112)', () => {
  const question = (id: string, text: string) => ({
    writes: [{ kind: 'question' as const, id, data: { id, dealId: 'd1', text }, expectedRev: null }],
    index: { dealId: 'd1', add: [{ kind: 'question' as const, id }] },
  });

  const title = 'reports the copy, keeps the pending proof, and reads the deal under a new id after a restart';
  for (const place of [undefined, '/onedrive/team']) it(`${title} (folder: ${place ?? 'none'})`, async () => {
    const shared = new Mem();
    const local = new Mem();
    const ids = ['office', 'fresh'];
    const where = place ? { place, machine: () => 'M1' } : {};
    const options = {
      local, shared, label: 'Office', user: () => 'adoe', clock: () => at, newId: () => ids.shift()!, ...where,
    };
    const first = new LogRepository(options);
    expectOk(await first.transaction(question('q1', 'Saved here')));
    const restore = refuse(shared, (text) => text.includes('"q2"'), () => new Error('EIO: refused'));
    expect((await first.transaction(question('q2', 'Refused by the shared folder'))).ok).toBe(false);
    restore();
    const proof = local.read(sidecar);
    expect(JSON.parse(proof!)).toHaveLength(1);
    const name = shared.list().find((n) => n.startsWith('changes-office-d1-'))!;
    const copy = { ...JSON.parse(shared.read(name)!.trim()), seq: 2 };
    const data = { ...copy.recs[0].data, id: 'q3', text: 'Copy' };
    copy.recs = [{ ...copy.recs[0], id: 'q3', ver: 'office.2.0', data }];
    shared.append(name, JSON.stringify(copy) + '\n');
    const synced = await first.sync();
    expect(synced.ok && synced.value.self.note).toBe(COPIED);
    expect(local.read(sidecar)).toBe(proof);
    await first.close();
    const restarted = new LogRepository(options);
    expect(restarted.id).toBe('fresh');
    const textOf = async (id: string) => {
      const read = await restarted.get('question', id);
      return read.ok ? (read.value?.envelope.data as Question | undefined)?.text : undefined;
    };
    expect(await textOf('q1')).toBe('Saved here');
    expect(await textOf('q3')).toBe('Copy');
    expect(local.read(sidecar)).toBe(proof);
    await restarted.close();
  });
});

function warmChangeFile() {
  const local = new Mem();
  const shared = new Mem();
  const lines = Array.from({ length: 2000 }, (_, index) => JSON.stringify(recordLine(index + 1)) + '\n');
  const original = lines.join('');
  local.write(file, original);
  shared.write(file, original);
  const changes = new LocalChanges(local, 'office');
  const read = vi.spyOn(shared, 'read');
  changes.heal(shared, file);
  expect(read).toHaveBeenCalledExactlyOnceWith(file);
  read.mockClear();
  changes.heal(shared, file);
  expect(read).not.toHaveBeenCalled();
  return { changes, shared, local, lines, original, read };
}

describe('change file heal with a warm comparison hint', () => {
  it.each(['same-size replacement', 'lost line', 'torn tail'] as const)('repairs a %s', (fault) => {
    const { changes, shared, lines, original, read } = warmChangeFile();
    const missing = lines[999];
    let repair = missing;
    if (fault === 'same-size replacement') {
      lines[999] = missing.replace('Please confirm', 'Kindly confirm');
    } else if (fault === 'lost line') {
      lines.splice(999, 1);
    } else {
      repair = ' (incomplete append)\n' + lines[1999];
      lines[1999] = lines[1999].trimEnd();
    }
    const damaged = lines.join('');
    if (fault === 'same-size replacement') {
      expect(damaged.length).toBe(original.length);
    }

    shared.files.set(file, damaged);
    changes.heal(shared, file);
    expect(read).toHaveBeenCalledExactlyOnceWith(file);
    expect(shared.files.get(file)).toBe(damaged + repair);
  });

  it('does not reread the shared copy to compare after each healthy append', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const { changes, shared, local, original, read } = warmChangeFile();
      const appended = Array.from({ length: 100 }, (_, index) => JSON.stringify(recordLine(2001 + index)) + '\n');
      for (const line of appended) {
        expectOk(changes.appendShared(shared, file, line, () => false));
        changes.heal(shared, file);
      }
      expect(read).not.toHaveBeenCalled();
      expect(shared.files.get(file)).toBe(original + appended.join(''));
      expect(local.files.get(file)).toBe(shared.files.get(file));
    } finally {
      clock.mockRestore();
    }
  });
});

it('checks only the disk tail for a healthy local append and still keeps a torn tail aside', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-local-tail-'));
  try {
    const local = nodeFolder(dir);
    const changes = new LocalChanges(local, 'office');
    const initial = JSON.stringify(recordLine(6)) + '\n';
    local.write(file, initial);
    const read = vi.spyOn(local, 'read');
    const first = changes.append(file, raw + '\n');
    changes.finish(first);
    expect(read).not.toHaveBeenCalledWith(file);

    const torn = JSON.stringify(recordLine(8));
    local.append(file, torn);
    const next = JSON.stringify(recordLine(9)) + '\n';
    changes.finish(changes.append(file, next));
    expect(read).toHaveBeenCalledWith(file);
    expect(local.read(file)).toBe(initial + raw + '\n' + next);
    expect(local.read(`torn-${file}`)).toBe(JSON.stringify(torn) + '\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['local', 'shared'])('keeps the reason a %s append ran out of disk space', (place) => {
  const local = new Mem();
  const shared = new Mem();
  const diagnostic = `unable to allocate the next change block on the ${place} volume`;
  const changes = new LocalChanges(local, 'office');
  (place === 'local' ? local : shared).append = () => {
    throw Object.assign(new Error(diagnostic), { code: 'ENOSPC' });
  };
  expect(changes.appendShared(shared, file, raw + '\n', () => true)).toEqual({
    ok: false,
    error: { kind: 'storageFull', message: 'The disk is full', cause: diagnostic },
  });
});

it('keeps all 1.1 million confirmed lines in journal order', () => {
  const count = 1_100_000;
  const local = new Mem();
  const confirmed = (index: number) => JSON.stringify({ pc: 'office', seq: index + 1 });
  const journal = Array.from({ length: count }, (_, index) => confirmed(index));
  local.write(file, journal.join('\n') + '\n');
  const lines = new LocalChanges(local, 'office').ownLines('office');
  expect(lines).toHaveLength(count);
  expect(lines.every((entry, index) => entry === journal[index])).toBe(true);
}, 30_000);

it('keeps a journal listing failure instead of returning an empty list', () => {
  const local = new Mem();
  const changes = new LocalChanges(local, 'office');
  const cause = new Error('journal directory access denied');
  vi.spyOn(local, 'list').mockImplementationOnce(() => { throw cause; });
  let diagnostic: string | undefined;
  try {
    changes.ownLines('office');
  } catch (error) {
    diagnostic = errorText(error);
  }
  expect(diagnostic).toContain(cause.message);
});

it('checks the local append boundary without rereading confirmed history', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changes-end-'));
  try {
    const local = nodeFolder(dir, []);
    const changes = new LocalChanges(local, 'office');
    const history = Array.from({ length: 2000 }, (_, index) => JSON.stringify(recordLine(index + 1)) + '\n').join('');
    local.write(file, history);
    const read = vi.spyOn(local, 'read');
    const line = JSON.stringify(recordLine(2001)) + '\n';
    changes.append(file, line);
    expect(read).not.toHaveBeenCalledWith(file);
    expect(local.read(file)).toBe(history + line);

    local.append(file, 'cut off');
    const next = JSON.stringify(recordLine(2002)) + '\n';
    changes.append(file, next);
    expect(local.read(file)).toBe(history + line + next);
    expect(local.read(`torn-${file}`)).toBe('"cut off"\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
