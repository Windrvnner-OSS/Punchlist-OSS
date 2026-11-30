// @vitest-environment node
// hashOfRoute is the inverse of routeFromHash: the address a deal kept as a copy moves to is the same
// whether it is read from the address or from the route (#1240).
import { describe, it, expect } from 'vitest';
import { routeFromHash } from '../../src/app/state';
import { hashOfRoute } from '../../src/app/routeHash';
import { movedHash } from '../../src/app/recovered';

const ulid = (prefix: string, tail: string) => `${prefix}_${tail.padStart(26, '0')}`;
const deal = ulid('d', 'A1');
const copy = ulid('d', 'B1');
const finding = ulid('f', 'A2');
const question = ulid('q', 'A3');
const conv = 'c1a2b3';
const ids = { [deal]: copy, [finding]: ulid('f', 'B2'), [question]: ulid('q', 'B3') };

describe('hashOfRoute', () => {
  it.each([
    ['overview', `overview-${deal}`],
    ['deal', `deal-${deal}`],
    ['checklist', `checklist-${deal}`],
    ['qa', `qa-${deal}`],
    ['finding', `finding-${deal}-${finding}`],
    ['q', `q-${deal}-${question}`],
    ['chat', 'chat'],
    ['chat with a conversation', `chat-${conv}`],
    ['chat with a deal and a conversation', `chat-${deal}-${conv}`],
    ['chat with a deal', `chat-${deal}`],
  ])('moves the %s address as the address itself does', (_name, hash) => {
    const route = routeFromHash(`#${hash}`);
    expect(hashOfRoute(route)).toBe(hash);
    expect(movedHash(hashOfRoute(route), ids)).toBe(movedHash(hash, ids));
  });
});
