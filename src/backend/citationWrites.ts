/** Validate citation placement before any durable write, including recovered and restored copies (#2062). */
import { CitedBody, CitedValue, findingPiecesFitSources, piecesFitSources, plainCited } from '../domain/citedValue';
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
  if (kind === 'question') return checkedQuestion(data);
  if (kind !== 'tombstone') return ok(data);
  if (!isObject(data)) return ok(data);
  const check = data.kind === 'finding' ? checkedFinding : data.kind === 'question' ? checkedQuestion : undefined;
  if (!check) return ok(data);
  const record = data;
  const snapshot = check(record.snapshot);
  if (!snapshot.ok) return snapshot;
  if (!Array.isArray(record.copies)) return ok({ ...record, snapshot: snapshot.value });
  const copies: unknown[] = [];
  for (const copy of record.copies) {
    if (!isObject(copy)) {
      copies.push(copy);
      continue;
    }
    const other = check(copy.snapshot);
    if (!other.ok) return other;
    copies.push({ ...copy, snapshot: other.value });
  }
  return ok({ ...record, snapshot: snapshot.value, copies });
}

export function checkedCitationWrites(writes: Write[]): Result<Write[]> {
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

function checkedResponse(value: unknown, sources: unknown, label: string) {
  if (value === undefined) return ok(value);
  if (typeof value === 'string') return ok(value);
  const pieces = CitedValue.safeParse(value);
  if (!pieces.success) return failedAs('rejected', `Question ${label} contains invalid pieces`, pieces.error);
  const count = Array.isArray(sources) ? sources.length : 0;
  if (!piecesFitSources(pieces.data, count)) {
    return fail(rejected(`A citation does not name a source on this ${label}`));
  }
  return ok(pieces.data);
}

/** Use the source list of each field, including restored and kept records (#2062). */
function checkedQuestion(data: unknown): Result<unknown> {
  if (!isObject(data)) return ok(data);
  const provenance = isObject(data.provenance) ? data.provenance : {};
  const response = checkedResponse(data.response, provenance.sources, 'response');
  if (!response.ok) return response;
  const answeredWithoutWords = data.status === 'answered' && !plainCited(response.value ?? '').trim();
  if (answeredWithoutWords) {
    return fail(rejected('An answered question must have a response'));
  }
  const record = response.value === data.response ? data : { ...data, response: response.value };
  if (!isObject(data.draft)) return ok(record);
  const text = checkedResponse(data.draft.text, data.draft.sources, 'draft');
  if (!text.ok) return text;
  if (text.value === data.draft.text) return ok(record);
  return ok({ ...record, draft: { ...data.draft, text: text.value } });
}
