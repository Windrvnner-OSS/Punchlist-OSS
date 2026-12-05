import { expect, test } from 'vitest';
import { z } from 'zod';
import { actionParseFailure } from '../../src/app/action';
import { commandParseFailure } from '../../src/app/command';

// A union input fails as one "Invalid input" unless the failure says which field of the closest branch was wrong,
// so a caller who typed an unknown layer sees the layer's accepted values (#1739).
const layer = z.enum(['broad', 'product']);
const paste = z.strictObject({ layer, text: z.string() });
const file = z.strictObject({ layer, path: z.string() });
const union = z.union([file, paste]);

test('an action refusal names the wrong field of the closest union branch', () => {
  const parsed = union.safeParse({ layer: 'general', text: 'a' });
  expect(parsed.success).toBe(false);
  const refused = actionParseFailure((parsed as { error: z.ZodError }).error);
  expect(refused).toMatchObject({ ok: false, error: { kind: 'invalid' } });
  const message = (refused as { error: { message: string } }).error.message;
  expect(message).toContain('broad');
  expect(message).not.toBe('Invalid input');
});

test('a command refusal puts the closest branch\'s fields in its field list', () => {
  const parsed = union.safeParse({ layer: 'general', text: 'a' });
  const refused = commandParseFailure((parsed as { error: z.ZodError }).error);
  const fields = (refused as { error: { fields: Record<string, string> } }).error.fields;
  expect(Object.keys(fields)).toContain('layer');
});
