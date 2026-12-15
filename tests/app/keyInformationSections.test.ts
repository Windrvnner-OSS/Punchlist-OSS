// @vitest-environment node
import { expect, it } from 'vitest';
import * as memory from '../../src/domain/dealMemory';
import { ok } from '../../src/domain/result';
import { financing, fixture } from './keyInformationKit';

it('updates a section in place from the sections it is shown and never repeats it', async (test) => {
  const seen: unknown[] = [];
  let operations: unknown[] = [financing];
  const f = await fixture(async (input: unknown) => {
    seen.push(input);
    return ok({ sent: 1, parties: [], operations });
  });
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: true });
  operations = [{ action: 'replace', heading: 'Financing', shown: 'A credit facility.\n', text: 'A term loan.' }];
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(seen[1]).toEqual({
    dealId: f.dealId, shown: [{ handle: 's1', heading: 'Financing', text: 'A credit facility.\n' }],
  });
  operations = [{ action: 'rename', heading: 'Financing', shown: 'A term loan.\n', newHeading: 'Debt' }];
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(memory.memoryText(f.deal(), 'details')).toBe('## Debt\nA term loan.\n');
  operations = [{ action: 'remove', heading: 'Debt', shown: 'A term loan.\n' }];
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(memory.memoryText(f.deal(), 'details')).toBe('');
});

it('refuses the whole details batch when a person changed a section after it was read, and names it', async (test) => {
  const f = await fixture(async () => ok({
    sent: 1, parties: [],
    operations: [
      { action: 'replace', heading: 'Financing', shown: 'A credit facility.\n', text: 'Overwrite' },
      { action: 'add', heading: 'Timeline', text: 'Signing in June.\n' },
    ],
  }));
  test.onTestFinished(() => f.session.dispose());
  const edited = '## Financing\nEdited by hand\n';
  expect(await f.edit({ memory: [{ topic: 'details', text: edited }] })).toMatchObject({ ok: true });
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(memory.memoryText(f.deal(), 'details')).toBe(edited);
  expect(f.deal().keyInfoError).toContain('Section "Financing" changed since it was read');
});

it('refuses the whole details batch when model text holds a section heading line', async (test) => {
  const f = await fixture(async () => ok({
    sent: 1, parties: [],
    operations: [
      { action: 'add', heading: 'Bad', text: 'x\n## Sneaky\n' },
      { action: 'add', heading: 'Good', text: 'y\n' },
    ],
  }));
  test.onTestFinished(() => f.session.dispose());
  expect(await f.lookup()).toMatchObject({ ok: true });
  expect(memory.memoryText(f.deal(), 'details')).toBe('');
  expect(f.deal().keyInfoError).toContain('cannot hold a line that starts with "## "');
});

it('keeps 40 sections the same size over ten lookups and returns them with one Undo', async (test) => {
  const body = `${'x'.repeat(2000)}\n`;
  const f = await fixture(async (input: unknown) => {
    const { shown } = input as { shown: { heading: string; text: string }[] };
    const held = new Map(shown.map((section) => [section.heading, section.text]));
    const operations = Array.from({ length: 40 }, (_unused, n) => {
      const heading = `Section ${n}`;
      return held.has(heading)
        ? { action: 'replace', heading, shown: held.get(heading), text: body }
        : { action: 'add', heading, text: body };
    });
    return ok({ sent: 1, parties: [], operations });
  });
  test.onTestFinished(() => f.session.dispose());
  const sizes: number[] = [];
  for (let run = 0; run < 10; run++) {
    expect(await f.lookup()).toMatchObject({ ok: true });
    sizes.push(memory.memoryText(f.deal(), 'details').length);
  }
  expect(new Set(sizes).size).toBe(1);
  expect(f.deal().keyInfoError).toBe('');
  expect(await f.store.undo(f.applied()!.id)).toMatchObject({ ok: true });
  expect(memory.memoryText(f.deal(), 'details')).toBe('');
});

