import { describe, expect, it } from 'vitest';
import { anthropicFormat, strictOpenAiSchema } from '../../src/backend/replySchema';

const reply = {
  type: 'object',
  properties: {
    text: { type: 'string', description: 'the answer' },
    sources: {
      type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    need: { type: 'string' },
  },
  required: ['text', 'sources'],
};

describe('anthropicFormat (the installed Anthropic SDK formatter, for Anthropic, Bedrock and Vertex Claude)', () => {
  it('closes every object, nested ones too, and keeps optional fields optional', () => {
    const { format } = anthropicFormat(reply).output_config as { format: { type: string; schema: any } };
    expect(format.type).toBe('json_schema');
    expect(format.schema.additionalProperties).toBe(false);
    expect(format.schema.properties.sources.items.additionalProperties).toBe(false);
    expect(format.schema.required).toEqual(['text', 'sources']);
    expect(format.schema.properties.need).toEqual({ type: 'string' });
  });

  it('leaves the input untouched', () => {
    const input = { type: 'object', properties: {}, additionalProperties: true };
    anthropicFormat(input);
    expect(input.additionalProperties).toBe(true);
  });
});

describe('strictOpenAiSchema (copy of openai-node toStrictJsonSchema)', () => {
  it('lists every property as required and closes objects', () => {
    const out = strictOpenAiSchema({
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: ['string', 'null'] } },
      required: ['a'],
    }) as any;
    expect(out.required).toEqual(['a', 'b']);
    expect(out.additionalProperties).toBe(false);
  });

  it('throws for an optional property that is not nullable', () => {
    expect(() => strictOpenAiSchema({
      type: 'object', properties: { a: { type: 'string' } }, required: [],
    })).toThrow('not supported by the API');
  });

  it('throws for tuple-form items', () => {
    expect(() => strictOpenAiSchema({
      type: 'object', properties: { a: { type: 'array', items: [{ type: 'string' }] } }, required: ['a'],
    })).toThrow('tuple-form');
  });
});
