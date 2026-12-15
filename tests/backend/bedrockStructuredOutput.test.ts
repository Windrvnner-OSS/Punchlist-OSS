import { describe, expect, it } from 'vitest';
import { bedrockTakesStructuredOutput } from '../../src/backend/bedrockStructuredOutput';

// the cells of each model's published Bedrock model card (bedrock-runtime features table and Invoke API cell)
describe('bedrockTakesStructuredOutput (model cards)', () => {
  it.each([
    'anthropic.claude-sonnet-5-5', 'global.anthropic.claude-haiku-5-5', 'us.anthropic.claude-sonnet-4-6',
    'anthropic.claude-opus-4-6-v1', 'us.anthropic.claude-opus-4-7', 'anthropic.claude-fable-5-2',
    'global.anthropic.claude-haiku-4-5-20251001-v1:0', 'anthropic.claude-opus-4-5-20251101-v1:0',
    'anthropic.claude-sonnet-4-5-20250929-v1:0', 'anthropic.claude-opus-5', 'anthropic.claude-sonnet-5',
    'anthropic.claude-fable-5', 'anthropic.claude-mythos-5-2', 'anthropic.claude-fable-5-1',
    'anthropic.claude-mythos-5-1', 'anthropic.claude-opus-5-5', 'anthropic.claude-opus-4-8',
  ])('sends the format to %s', (id) => expect(bedrockTakesStructuredOutput(id)).toBe(true));

  it.each([
    'anthropic.claude-sonnet-4-20250514-v1:0', 'anthropic.claude-opus-4-1-20250805-v1:0',
    'anthropic.claude-3-haiku-20240307-v1:0', 'anthropic.claude-mythos-5', 'anthropic.claude-sonnet-9-9',
  ])('sends nothing to %s', (id) => expect(bedrockTakesStructuredOutput(id)).toBe(false));

  it('sends nothing to an opaque inference profile id, which no card lists', () => {
    expect(bedrockTakesStructuredOutput('arn:aws:bedrock:us-east-1:1:application-inference-profile/x')).toBe(false);
  });
});
