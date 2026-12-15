import { describe, expect, it } from 'vitest';
import { countTokensRoot } from '../../src/backend/cloudClaude';

const root = (host: string, location: string) =>
  `https://${host}/v1/projects/p1/locations/${location}/publishers/anthropic/models`;

// Anthropic's Vertex page: count-tokens:rawPredict is offered in global, us, eu and asia-southeast1 only
describe('the Vertex sign-in check address', () => {
  it.each(['global', 'us', 'eu', 'asia-southeast1'])('keeps %s', (location) => {
    const address = root('aiplatform.googleapis.com', location);
    expect(countTokensRoot(address)).toBe(address);
  });

  it('moves a location without count-tokens to global', () => {
    expect(countTokensRoot(root('europe-west1-aiplatform.googleapis.com', 'europe-west1')))
      .toBe(root('aiplatform.googleapis.com', 'global'));
  });

  it('keeps the host of a custom address and changes only its location', () => {
    expect(countTokensRoot(root('vertex.example', 'us-east5'))).toBe(root('vertex.example', 'global'));
  });
});
