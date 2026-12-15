import { describe, expect, it } from 'vitest';
import { closedSchema, strictOpenAiSchema } from '../../src/backend/replySchema';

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

describe('closedSchema (the Anthropic SDK schema transform, for Anthropic, Bedrock and Vertex Claude)', () => {
  it('closes every object, nested ones too, and keeps optional fields optional', () => {
    const out = closedSchema(reply) as any;
    expect(out.additionalProperties).toBe(false);
    expect(out.properties.sources.items.additionalProperties).toBe(false);
    expect(out.required).toEqual(['text', 'sources']);
    expect(out.properties.need).toEqual({ type: 'string' });
  });

  it('replaces another additionalProperties value and leaves the input untouched', () => {
    const input = { type: 'object', properties: {}, additionalProperties: true };
    expect((closedSchema(input) as any).additionalProperties).toBe(false);
    expect(input.additionalProperties).toBe(true);
  });

  it('moves a keyword the API does not take into the description instead of dropping it', () => {
    const out = closedSchema({ type: 'object', properties: { n: { type: 'integer', minimum: 1 } } }) as any;
    expect(out.properties.n.description).toBe('{minimum: 1}');
    expect(out.properties.n.minimum).toBeUndefined();
  });

  it('throws on a node with no type', () => {
    expect(() => closedSchema({ type: 'object', properties: { x: {} } })).toThrow('must have a type');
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
