/** Validate finding placement before any durable write, including recovered and restored copies (#2062). */
import { CitedBody, findingPiecesFitSources } from '../domain/citedValue';
import { fail, failedAs, ok, rejected, type Result } from '../domain/result';
import type { Write } from '../ports';
import { isObject } from './lenient';

function checkedFinding(data: unknown): Result<unknown> {
  const record = data;
  if (!isObject(record)) return ok(data);
  if (!Array.isArray(record.body)) return ok(data);
  if (record.body.every((paragraph) => typeof paragraph === 'string')) return ok(data);
  const body = CitedBody.safeParse(record.body);
  const count = Array.isArray(record.sources) ? record.sources.length : 0;
  if (!body.success) return failedAs('rejected', 'Finding detail contains invalid pieces', body.error);
  if (!findingPiecesFitSources(body.data, count)) {
    return fail(rejected('Finding detail contains a citation that does not name a source'));
  }
  return ok({ ...record, body: body.data });
}

function checkedData(kind: Write['kind'], data: unknown): Result<unknown> {
  if (kind === 'finding') return checkedFinding(data);
  if (kind !== 'tombstone') return ok(data);
  if (!isObject(data)) return ok(data);
  if (data.kind !== 'finding') return ok(data);
  const record = data;
  const snapshot = checkedFinding(record.snapshot);
  if (!snapshot.ok) return snapshot;
  if (!Array.isArray(record.copies)) return ok({ ...record, snapshot: snapshot.value });
  const copies: unknown[] = [];
  for (const copy of record.copies) {
    if (!isObject(copy)) {
      copies.push(copy);
      continue;
    }
    const other = checkedFinding(copy.snapshot);
    if (!other.ok) return other;
    copies.push({ ...copy, snapshot: other.value });
  }
  return ok({ ...record, snapshot: snapshot.value, copies });
}

export function checkedFindingWrites(writes: Write[]): Result<Write[]> {
  const checked: Write[] = [];
  for (const write of writes) {
    const data = checkedData(write.kind, write.data);
    if (!data.ok) return data;
    const alongside: unknown[] = [];
    for (const value of write.alongside ?? []) {
      const other = checkedData(write.kind, value);
      if (!other.ok) return other;
      alongside.push(other.value);
    }
    checked.push({ ...write, data: data.value, ...(write.alongside ? { alongside } : {}) });
  }
  return ok(checked);
}
