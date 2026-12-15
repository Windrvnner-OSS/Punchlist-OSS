// @vitest-environment node
import { Readable } from 'node:stream';
import { expect, test } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { confirmHere } from '../../src/cli/confirm';
import { render } from '../../src/cli/output';
import { Deal } from '../../src/domain/model';
import { fail, invalid, ok, resultValue } from '../../src/domain/result';
import { make } from './conversationsKit';

const createdAt = '2026-11-02T12:30:00.000Z';
const input = { name: 'Lucerne', counterparty: 'North Capital', technology: 'Wind', folders: [] };

async function withPortfolio(run: (session: ReturnType<typeof createCatalogSession>) => Promise<void>) {
  const world = make();
  const session = createCatalogSession(world.store);
  try {
    await seedPortfolio(world);
    await run(session);
  } finally {
    session.dispose();
    await world.store.quiesce();
  }
}

async function seedPortfolio({ repo, store }: ReturnType<typeof make>) {
  const writes = Array.from({ length: 300 }, (_, index) => {
    const data = Deal.parse({
      id: `d_${String(index).padStart(26, '0')}`,
      rev: 0,
      name: index === 0 ? 'Project Lucerne' : `Project Lucerne ${index}`,
      counterparty: input.counterparty,
      technology: 'Solar PV',
      createdAt,
      updatedAt: createdAt,
    });
    return { kind: 'deal' as const, id: data.id, data, expectedRev: null };
  });
  resultValue(await repo.transaction({
    writes,
    index: { dealId: '_', add: writes.map(({ kind, id }) => ({ kind, id })) },
    audit: [],
  }));
  await store.boot();
  expect(Object.keys(store.get().deals)).toHaveLength(300);
}

test('a same-name twin has one impact in the confirmation and JSON, and the prompt labels it', async () => {
  await withPortfolio(async (session) => {
    const shown = resultValue(await session.dispatch({ name: 'CreateDeal', input }));
    if (shown.kind !== 'confirmation') throw new Error('Expected CreateDeal confirmation');
    const expected = {
      twin: {
        counterparty: 'North Capital',
        newCounterparty: 'North Capital',
        createdAt,
        structure: '',
        newStructure: '',
        sector: '',
        newSector: '',
        technology: 'Solar PV',
        newTechnology: 'Wind',
        documentsMatched: null,
        documentsInExistingRoom: null,
        documentsInNewFolders: null,
      },
    };
    const output: string[] = [];
    const client = { ...session, stageFile: async () => fail(invalid('No file to stage')) };
    await confirmHere(client, shown, Readable.from(['n\n']), { write: (text) => output.push(text) });
    const json = JSON.parse(render('add deals', null, ok(shown), 'json').text);
    expect(shown.impact).toEqual(expected);
    expect(output.some((line) => line.startsWith('  Impact: '))).toBe(false);
    expect(output).toContain('  Counterparty: existing "North Capital", new "North Capital"\n'
      + '  Structure: existing "", new ""\n'
      + '  Sector: existing "", new ""\n  Technology: existing "Solar PV", new "Wind"\n'
      + `  Created: ${createdAt}\n`
      + '  Documents with the same name and size: not compared (no folders were given)\n');
    expect(json.data.impact).toEqual(expected);
  });
});

test('a distinct deal is created without a confirmation', async () => {
  await withPortfolio(async (session) => {
    const outcome = resultValue(await session.dispatch({
      name: 'CreateDeal', input: { ...input, counterparty: 'South Capital' },
    }));
    expect(outcome.kind).toBe('command');
  });
});
