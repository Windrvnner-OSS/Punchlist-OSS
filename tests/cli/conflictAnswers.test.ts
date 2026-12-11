import { expect, test } from 'vitest';
import { expectConflictAnswers, type Clash } from './proof/conflictAnswers';

const recordId = 'ppa-question';
const office = 'The executed PPA was uploaded to the data room.';
const home = 'The signature pages have not been received.';
const expected = new Map([[recordId, [office, home]]]);

function conflict(secondId: string, secondResponse: string): Clash {
  return { recordId, versions: [
    { id: 'office-edit', data: { id: recordId, response: office } },
    { id: 'home-edit', data: { id: secondId, response: secondResponse } },
  ] };
}

test('two heads cannot conceal a missing authored response', () => {
  expectConflictAnswers([conflict(recordId, home)], expected);
  expect(() => expectConflictAnswers([conflict(recordId, office)], expected)).toThrow();
});

test('the correct words on the wrong question do not count as preservation', () => {
  expect(() => expectConflictAnswers([conflict('lease-question', home)], expected)).toThrow();
});
