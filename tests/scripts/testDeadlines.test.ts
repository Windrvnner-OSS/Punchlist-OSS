// @vitest-environment node
// A longer timeout that pads the whole suite hides a regression (docs/review-prompt.md): the suite keeps vitest's own
// deadlines, and a test that needs longer passes its own, as `processTimeout` does for real-disk tests.
import { expect, it } from 'vitest';
import config from '../../vitest.config';

it('leaves the suite on vitest\'s default test deadline', () => {
  expect(config.test?.testTimeout).toBeUndefined();
});

it('leaves the suite on vitest\'s default hook deadline', () => {
  expect(config.test?.hookTimeout).toBeUndefined();
});
