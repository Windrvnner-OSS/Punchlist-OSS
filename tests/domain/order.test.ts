// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { byName, groupedWorkstreams } from '../../src/domain/order';
import { WORKSTREAMS } from '../../src/domain/model';

describe('the order of a list a person picks from', () => {
  it('is A to Z as a person reads it: case and accents aside, numbers by value', () => {
    expect(['Wind', 'battery storage', 'Éolien', 'Phase 10', 'Phase 2', 'LNG', 'data centers'].sort(byName))
      .toEqual(['battery storage', 'data centers', 'Éolien', 'LNG', 'Phase 2', 'Phase 10', 'Wind']);
  });

  it('keeps names that differ only in case in one fixed order, whatever order they came in', () => {
    expect(['legal', 'Legal'].sort(byName)).toEqual(['Legal', 'legal'].sort(byName));
    expect(byName('Legal', 'legal')).not.toBe(0);
  });

  it('sorts 2,000 names from 30 workstreams at once', () => {
    const names = Array.from({ length: 2000 }, (_, i) => `Workstream ${(i * 7919) % 30}`);
    const out = groupedWorkstreams(names);
    expect(out).toHaveLength(30);
    expect(out.slice(0, 4)).toEqual(['Workstream 0', 'Workstream 1', 'Workstream 2', 'Workstream 3']);
    expect(out.at(-1)).toBe('Workstream 29');
  });
});

it('groups matching workstream spellings and lists blank workstreams last', () => {
  const spellings = ['legal', ' Légal ', 'LEGAL', 'Phase 10', 'Phase 2', '', '  '];
  expect(groupedWorkstreams(spellings)).toEqual(['Legal', 'Phase 2', 'Phase 10', 'No workstream']);
});

it('labels a group with a configured workstream spelling when it has one, so a stray spelling never renames it', () => {
  const configured = WORKSTREAMS[0];
  const stray = configured.toUpperCase();
  expect(stray).not.toBe(configured);
  expect(groupedWorkstreams([stray, configured, configured, stray])).toEqual([configured]);
  expect(groupedWorkstreams(['DEAL ROOM', 'Deal room'])).toEqual(['DEAL ROOM']);
});
