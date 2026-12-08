import { expect, it } from 'vitest';
import { ok } from '../../src/domain/result';
import { action, descriptions, entry, rows, setup, text } from './runnerHarness';

it('shows every offer, approval and retry point, then confirms the batch once', async () => {
  const links = [
    { point: 'i:first', questionId: 'q_first', fingerprint: 'approval-first' },
    { point: 'i:second', questionId: 'q_second', fingerprint: 'approval-second' },
  ];
  const data = { points: [{ key: 'i:add', text: 'New question' }], links, out: [{ key: 'i:retry' }] };
  const names = ['PreviewUnresolved', 'ApplyUnresolved'];
  const cli = setup({
    tty: true, stdin: 'yes\n',
    rows: [...rows, { name: 'add unresolved', aliases: [], entries: names, by: [
      { entry: names[0], when: { flag: 'preview' } }, { entry: names[1] },
    ] }],
    descriptions: [
      ...descriptions, entry(names[0], { dealId: text }, ['dealId']),
      entry(names[1], {
        dealId: text, points: { type: 'array' }, links: { type: 'array' }, out: { type: 'array' },
      }, ['dealId', 'points', 'links']),
    ],
    reply(request) {
      if (request.name === names[0]) return action(data);
      if (request.name === names[1]) {
        return ok({
          kind: 'confirmation', receipt: 'one-receipt', stage: 'approve', affected: [], impact: request.input,
        });
      }
    },
  });
  expect(await cli.go('add', 'unresolved', '--deal', 'd_a')).toBe(0);
  expect(cli.wrote(names[1])).toEqual([{ name: names[1], input: { dealId: 'd_a', ...data } }]);
  expect(cli.confirms).toEqual([{ receipt: 'one-receipt', answer: { kind: 'approve' } }]);
  // the list under the question is part of the prompt, so it is on stderr
  const shown = cli.err.join('');
  for (const link of links) {
    expect(shown).toContain(link.questionId);
    expect(shown).toContain(link.fingerprint);
  }
  expect(shown).toContain('i:retry');
});
