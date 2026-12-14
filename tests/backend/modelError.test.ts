import { describe, expect, it } from 'vitest';
import { classify } from '../../src/backend/modelError';

describe('model refusal classification', () => {
  it.each([
    'prompt is too long', 'input is too long', 'too many tokens', 'too many input tokens',
    'too many prompt tokens', 'context length', 'context window', 'context limit', 'maximum context',
    'input token count', 'exceeds the context', 'exceeds available input tokens', 'exceeds prompt',
    'exceeds maximum number of tokens', 'exceeds token limit', 'request too large', 'request entity too large',
    'inputs tokens', 'inputs must have less than 100 tokens',
  ])('recognizes the existing length wording %s', (text) => {
    expect(classify({ provider: 'north', status: 400, text })?.code).toBe('toolong');
  });

  it('classifies 2,000 generated refusals without mistaking a throttle or upload for length', () => {
    const providers = ['openai', 'claude', 'north', 'bedrock', 'vertex'] as const;
    for (let index = 0; index < 2000; index++) {
      const provider = providers[index % providers.length];
      const text = `Request ${index}: too many tokens`;
      const status = [400, 429, 413, 422][Math.floor(index / providers.length) % 4];
      const upload = status === 413;
      const error = classify({ provider, status, text, upload });
      expect(error?.code).toBe(status === 429 ? 'unreachable' : upload ? undefined : 'toolong');
      expect(error?.cause).toBe(text);
    }
  });

  it.each([400, 413])('does not retry a refusal on HTTP %s merely because of a header', (status) => {
    const headers = new Headers({ 'x-should-retry': 'true' });
    expect(classify({ provider: 'openai', status, headers, text: 'Refused' })?.retryable).toBe(false);
  });

  it('does not let the outer retry override a provider refusal to retry', () => {
    const headers = new Headers({ 'x-should-retry': 'false' });
    expect(classify({ provider: 'openai', status: 503, headers, text: 'Unavailable' })?.retryable).toBe(false);
  });

  it('uses a provider context code before wording', () => {
    expect(classify({
      provider: 'openai', status: 400, providerCode: 'context_length_exceeded', text: 'Request refused',
    })?.code).toBe('toolong');
  });
});

it.each([
  ['openai', 'insufficient_quota'],
  ['openai', 'credit_balance_exhausted'],
  ['openai', 'project_spend_limit_exceeded'],
  ['openai', 'organization_spend_limit_exceeded'],
  ['openai', 'api_key_spend_limit_exceeded'],
  ['openai', 'organization_usage_limit_exceeded'],
  ['chatgpt', 'subscription_sharing_usage_limit_exceeded'],
] as const)('%s recognizes its cap code %s', (provider, providerCode) => {
  const text = 'This account is capped until midnight.';
  const headers = new Headers({ 'x-should-retry': 'true' });
  expect(classify({ provider, providerCode, status: 429, text, headers })).toMatchObject({
    reason: 'quota', retryable: false, code: 'unreachable', providerCode, message: text, cause: text,
  });
});

it.each([
  ['north', 'insufficient_quota'],
  ['bedrock', 'ThrottlingException'],
  ['vertex', 'RESOURCE_EXHAUSTED'],
] as const)('%s keeps %s in the ordinary busy path', (provider, providerCode) => {
  const error = classify({ provider, providerCode, status: 429, text: 'Account quota exceeded' });
  expect(error).toMatchObject({ code: 'unreachable', providerCode });
  expect(error).not.toHaveProperty('reason');
});

it('returns a quota Failure with the complete diagnostic in its structured cause', async () => {
  const { failure } = await import('../../src/backend/aiFailure');
  const error = Object.assign(new Error('Budget reached.', { cause: new Error('Resets at midnight.') }), {
    provider: 'openai', model: 'fixture-model', code: 'unreachable', reason: 'quota',
  });
  const diagnostic = 'openai (fixture-model): Budget reached.: Resets at midnight.';
  expect(failure(error, 'Could not check')).toEqual({
    ok: false,
    error: { kind: 'unreachable', reason: 'quota', message: diagnostic, cause: diagnostic },
  });
});

it('a prompt blocked by the content filter (400 content_filter) is a declined prompt with its text kept', () => {
  const text = "The prompt triggered the service's content management policy.";
  expect(classify({ provider: 'openai', status: 400, providerCode: 'content_filter', text }))
    .toMatchObject({ code: 'declined', retryable: false, message: text, providerCode: 'content_filter' });
});

it('Bedrock ThrottlingException on a 400 (its common-errors page) is retried like a 429', () => {
  expect(classify({ provider: 'bedrock', status: 400, providerCode: 'ThrottlingException', text: 'Too many requests' }))
    .toMatchObject({ code: 'unreachable', status: 400, providerCode: 'ThrottlingException' });
});

// the troubleshooting page: "Try again after 15 minutes"
describe('a Bedrock 403 whose error type is MPAgreementBeingCreated', () => {
  const text = 'Your AWS Marketplace subscription for this model is still being processed';

  it('is the service not being ready yet, to ask again after 15 minutes', () => {
    expect(classify({ provider: 'bedrock', status: 403, providerCode: 'MPAgreementBeingCreated', text }))
      .toMatchObject({
        code: 'unreachable', status: 403, providerCode: 'MPAgreementBeingCreated', retryAfterMs: 900_000,
      });
  });

  it.each([
    ['bedrock', 'AccessDeniedException'],
    ['vertex', 'MPAgreementBeingCreated'],
  ] as const)('is not asked again for %s with %s', (provider, providerCode) => {
    expect(classify({ provider, status: 403, providerCode, text })).toMatchObject({ retryable: false });
    expect(classify({ provider, status: 403, providerCode, text })).not.toMatchObject({ code: 'unreachable' });
  });
});

it.each([
  'You have reached your specified API usage limits',
  'You have reached your specified workspace API usage limits',
])('Claude\'s self-set usage limit "%s" (a 400 with no code) is a quota failure', (start) => {
  const text = `${start}. You will regain access on 2027-01-01 at 00:00 UTC.`;
  expect(classify({ provider: 'claude', status: 400, text }))
    .toMatchObject({ reason: 'quota', retryable: false, code: 'unreachable', message: text });
});
