// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { LogRepository } from '../../src/backend/logRepository';
import { clock, laptopEdits, Mem, relay, texts, val } from './logRepositoryKit';

const heldSave = vi.hoisted(() => ({ settle: 15 * 60_000 }));

vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  return {
    ...actual,
    control: {
      ...actual.control,
      timings: { ...actual.control.timings, get heldSaveSettle() { return heldSave.settle; } },
    },
  };
});

it('releases only a judged old save after configured settle', async ({ onTestFinished }) => {
  const { A } = await relay(laptopEdits);
  heldSave.settle = 40;
  onTestFinished(() => {
    heldSave.settle = 15 * 60_000;
  });
  const day = 24 * 60 * 60_000;
  let now = Date.parse(clock()) + day / 2;
  const openDesk = async () => {
    const repo = new LogRepository({
      shared: A.shared, local: new Mem(), label: 'Desk', user: () => 'test',
      clock: () => new Date(now).toISOString(),
    });
    onTestFinished(() => repo.close());
    await repo.ready();
    return repo;
  };
  const young = await openDesk();
  expect(val(await young.sync()).waiting).toHaveLength(1);
  now += 40;
  expect(val(await young.sync()).waiting).toHaveLength(1);
  now += day;
  const first = await openDesk();
  expect(val(await first.sync()).waiting).toHaveLength(1);
  now += 39;
  expect(val(await first.sync()).waiting).toHaveLength(1);
  const restarted = await openDesk();
  now += 1;
  expect(val(await restarted.sync()).waiting).toHaveLength(1);
  now += 38;
  expect(val(await restarted.sync()).waiting).toHaveLength(1);
  now += 1;
  const released = val(await restarted.sync());
  expect(released.waiting).toEqual([]);
  expect(released.clashes?.map(({ id }) => id)).toEqual(['q1']);
  expect((await texts(restarted, 'q1')).sort()).toEqual(['edited again on the laptop', 'one']);
});
