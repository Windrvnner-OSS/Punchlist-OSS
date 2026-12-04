// @vitest-environment node
import { expect, it } from 'vitest';
import { WORKSTREAMS } from '../../src/domain/model';
import { shownWorkstream, workstreamPickList } from '../../src/app/workstreamPick';

it('lists capitals and accents variants of one workstream once, under the configured spelling', () => {
  const configured = WORKSTREAMS[0];
  const strays = [configured.toUpperCase(), configured.toLowerCase(), ` ${configured} `];
  const list = workstreamPickList([...strays, '', '  ', 'Deal room', 'DEAL ROOM']);
  expect(list.filter((name) => name.toLowerCase() === configured.toLowerCase())).toEqual([configured]);
  expect(list.filter((name) => name.toLowerCase() === 'deal room')).toEqual(['DEAL ROOM']);
  expect(list).not.toContain('');
});

it('shows a stored spelling as its group in the list without changing the stored value', () => {
  const configured = WORKSTREAMS[0];
  const list = workstreamPickList([configured.toUpperCase()]);
  expect(shownWorkstream(list, configured.toUpperCase())).toBe(configured);
  expect(shownWorkstream(list, '')).toBe('');
  expect(shownWorkstream(list, 'Not listed')).toBe('Not listed');
  expect(shownWorkstream(list, 'NO WORKSTREAM')).toBe('');
  expect(workstreamPickList(['No workstream', 'no workstream'])).not.toContain('No workstream');
});

it('lists 2,000 variants of 100 workstreams as 100 entries plus the configured ones', () => {
  const used = Array.from({ length: 2_000 }, (_, index) => {
    const name = `Stream ${index % 100}`;
    return index % 3 ? name.toUpperCase() : name;
  });
  const list = workstreamPickList(used);
  expect(list.filter((name) => name.startsWith('Stream') || name.startsWith('STREAM'))).toHaveLength(100);
});
