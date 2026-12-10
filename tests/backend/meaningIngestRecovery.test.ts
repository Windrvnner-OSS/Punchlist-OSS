// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { dealId, setup, saveDeal } from './meaningIngestKit';
import { expect, it, vi } from 'vitest';
import * as conversion from '../../src/backend/convert';
import { idOf, pdf, put, val } from './docsKit';
import { processTimeout } from '../deadlines';

it('retries only the missing frame in an unchanged room of 1,000 documents and 14,500 pages', async () => {
  const fixture = setup();
  await saveDeal(fixture.backend, [fixture.room]);
  const topics = ['Credit agreement', 'Lease schedule', 'Board minutes', 'Tax certificate'];
  for (let index = 0; index < 1000; index++) {
    const topic = topics[index % topics.length];
    const document = `${topic} for facility ${index + 1}`;
    put(fixture.room, `${topic}/${document}.pdf`, pdf(document, index % 2 ? 14 : 15));
  }
  const look = vi.spyOn(conversion, 'pdfLook');
  fixture.encode.mockRejectedValueOnce(new Error('encoder stopped'));
  await fixture.index();
  expect(look).toHaveBeenCalledTimes(1000);
  expect(fixture.windows()).toHaveLength(14_500);
  expect(val(await fixture.backend.docs.freshen!(dealId))).toBe('running');
  await fixture.docs.settled(dealId);
  expect(look).toHaveBeenCalledTimes(1001);
  expect(val(await fixture.backend.docs.freshen!(dealId))).toBe('same');
  expect(look).toHaveBeenCalledTimes(1001);
  expect(fixture.dispose).toHaveBeenCalledTimes(2);
}, processTimeout);

it('resumes an attachment-only inventory and closes the injected index with the backend', async () => {
  const fixture = setup();
  await saveDeal(fixture.backend, []);
  const bytes = pdf('Signing authorities', 105);
  const id = idOf(bytes);
  fixture.encode.mockRejectedValueOnce(new Error('worker stopped'));
  val(await fixture.backend.docs.attach(dealId, { name: 'Authorities.pdf', bytes }));
  expect(await fixture.meaning.needs(dealId, id)).toBe(true);
  expect(val(await fixture.backend.docs.freshen!(dealId))).toBe('running');
  await fixture.docs.settled(dealId);
  expect(await fixture.meaning.needs(dealId, id)).toBe(false);
  expect((await fixture.meaning.rank(dealId, 'authorities', [id])).status).toEqual({
    serving: 'small', indexed: 1, total: 1, unembedded: 0,
  });
  await fixture.backend.close();
  await expect(fixture.meaning.needs(dealId, id)).rejects.toThrow('Meaning search is closed.');
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
