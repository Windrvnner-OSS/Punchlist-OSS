import { describe, expect, it } from 'vitest';
import { anthropicFormat, strictOpenAiSchema } from '../../src/backend/replySchema';
import {
  AFFECTED_SCHEMA, PARAGRAPHS_SCHEMA, SUGGEST_QUESTION_SCHEMA,
} from '../../src/backend/replySchemas';

const registry = { AFFECTED_SCHEMA, PARAGRAPHS_SCHEMA, SUGGEST_QUESTION_SCHEMA };

describe('every reply schema the app sends', () => {
  for (const [name, schema] of Object.entries(registry)) {
    it(`${name} goes through both provider transforms`, () => {
      expect(() => anthropicFormat(schema)).not.toThrow();
      expect(() => strictOpenAiSchema(schema)).not.toThrow();
    });

    it(`${name} names every property as required so OpenAI strict mode takes it as written`, () => {
      const out = strictOpenAiSchema(schema) as { required: string[]; properties: object };
      expect(out.required).toEqual(Object.keys(out.properties));
    });
  }

  it('the optional-property and union counts stay under the Anthropic and Bedrock limits', () => {
    const text = JSON.stringify(Object.values(registry));
    expect((text.match(/"type":\[/g) ?? []).length).toBeLessThanOrEqual(16);
  });
});
