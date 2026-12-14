// @vitest-environment node
// A reply contract sent to Bedrock must keep within its structured-output limits: every object closed to other
// properties, at most 12 optional properties and at most 16 union-typed ones in the whole schema.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bedrockSchemaProblems } from '../../src/backend/replySchema';

/** an object with `count` properties named p1, p2 ... each of type `member` */
const many = (count: number, member: () => z.ZodType) =>
  z.object(Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i + 1}`, member()])));

describe('the Bedrock limits on a reply contract', () => {
  it('a contract within them has no problem', () => {
    const rows = z.array(z.object({ id: z.string(), note: z.string().optional(), page: z.number().nullable() }));
    expect(bedrockSchemaProblems(z.object({ rows, more: many(11, () => z.string().optional()) }))).toEqual([]);
  });

  it('an object open to other properties is a problem', () => {
    expect(bedrockSchemaProblems(z.object({ row: z.looseObject({ id: z.string() }) }))).toEqual([
      'an object does not set additionalProperties to false',
    ]);
  });

  it('more than 12 optional properties across nested objects is a problem', () => {
    const contract = z.object({ outer: z.string().optional(), inner: many(12, () => z.string().optional()) });
    expect(bedrockSchemaProblems(contract)).toEqual(['13 optional properties, more than 12']);
  });

  it('more than 16 union-typed properties is a problem', () => {
    expect(bedrockSchemaProblems(many(17, () => z.string().nullable()))).toEqual([
      '17 union-typed properties, more than 16',
    ]);
  });
});
