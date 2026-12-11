import { expect, it } from 'vitest';
import { publishResponseCheckNotice } from '../../src/app/responseCheckNotices';
import { fail, ok } from '../../src/domain/result';
import { responseCheckFailure } from './decisionsKit';

it('preserves the provider, model and original cause in the failure notice', () => {
  const texts: string[] = [];
  const result = fail({ ...responseCheckFailure.error, cause: 'Claude (test-model): HTTP 429: retry later' });

  publishResponseCheckNotice(result, (text) => texts.push(text));

  expect(texts).toEqual(['the service said no (Claude (test-model): HTTP 429: retry later)']);
});

it('combines unique notices and withheld reasons in their original order', () => {
  const texts: string[] = [];
  const result = ok({
    heard: [],
    marked: [],
    notices: ['First notice.', 'First notice.'],
    withheld: { f_1: 'Evidence is unavailable.', f_2: 'First notice.', f_3: 'Evidence is unavailable.' },
  });

  publishResponseCheckNotice(result, (text) => texts.push(text));

  expect(texts).toEqual(['First notice. Evidence is unavailable.']);
});

it('publishes no notice for a successful check with nothing to report', () => {
  const texts: string[] = [];

  publishResponseCheckNotice(ok({ heard: [], marked: [] }), (text) => texts.push(text));

  expect(texts).toEqual([]);
});
