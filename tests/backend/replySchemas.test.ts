import { describe, expect, it } from 'vitest';
import { anthropicFormat } from '../../src/backend/replySchema';
import {
  AFFECTED_SCHEMA, PARAGRAPHS_SCHEMA, SUGGEST_QUESTION_SCHEMA,
} from '../../src/backend/replySchemas';

function expectStrictShape(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(expectStrictShape);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const object = node as { type?: unknown; properties?: object; required?: string[] };
  if (object.type === 'object') {
    expect((object as { additionalProperties?: boolean }).additionalProperties).toBe(false);
    expect(object.required).toEqual(Object.keys(object.properties ?? {}));
  }
  Object.values(object).forEach(expectStrictShape);
}

const registry = { AFFECTED_SCHEMA, PARAGRAPHS_SCHEMA, SUGGEST_QUESTION_SCHEMA };

describe('every reply schema the app sends', () => {
  for (const [name, schema] of Object.entries(registry)) {
    it(`${name} goes through the Anthropic formatter`, () => {
      expect(() => anthropicFormat(schema)).not.toThrow();
    });

    it(`${name} is written as OpenAI strict mode takes it: closed objects, every property required`, () => {
      expectStrictShape(schema);
    });
  }

  it('the optional-property and union counts stay under the Anthropic and Bedrock limits', () => {
    const text = JSON.stringify(Object.values(registry));
    expect((text.match(/"type":\[/g) ?? []).length).toBeLessThanOrEqual(16);
  });
});
