// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { processDeadlines } from '../setup/processDeadlines';
import { dealId, setup, saveDeal } from './meaningIngestKit';
import { expect, it, vi } from 'vitest';
import * as conversion from '../../src/backend/convert';
import { idOf, pdf, put, tmp, val } from './docsKit';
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
  expect(await fixture.meaning.needs(dealId, id, 1)).toBe(true);
  expect(val(await fixture.backend.docs.freshen!(dealId))).toBe('running');
  await fixture.docs.settled(dealId);
  expect(await fixture.meaning.needs(dealId, id, 1)).toBe(false);
  expect((await fixture.meaning.rank(dealId, 'authorities', [id])).status).toEqual({
    serving: 'small', indexed: 1, total: 1, unembedded: 0,
  });
  await fixture.backend.close();
  await expect(fixture.meaning.needs(dealId, id, 1)).rejects.toThrow('Meaning search is closed.');
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

it('reuses synced rows on room discovery, unchanged recheck and attachment retry', async () => {
  const vectorShare = path.join(tmp(), 'vectors');
  const recheck = setup({ vectorShare });
  const reader = setup({ vectorShare });
  const publisher = setup({ vectorShare });
  const attachment = pdf('Signing authorities', 3);
  const pendingRoom = pdf('Pending room document', 3);
  for (const fixture of [recheck, reader, publisher]) {
    await saveDeal(fixture.backend, [fixture.room]);
    for (let index = 0; index < 120; index++) {
      put(fixture.room, `facility-${index}.pdf`, pdf(`Credit agreement for facility ${index}`, 3));
    }
    put(fixture.room, 'pending.pdf', pendingRoom);
  }
  const encode = recheck.encode.getMockImplementation()!;
  recheck.encode.mockImplementation(async (model, kind, texts) => {
    if (texts.some((text) => /^(Signing authorities|Pending room document)/.test(text))) {
      throw new Error('Stand-in encoder interrupted');
    }
    return encode(model, kind, texts);
  });
  const file = { name: 'Authorities.pdf', bytes: attachment };
  val(await recheck.backend.docs.attach(dealId, file));
  reader.encode.mockRejectedValueOnce(new Error('Stand-in encoder interrupted'));
  val(await reader.backend.docs.attach(dealId, file));
  expect(await reader.meaning.missing(dealId, [idOf(attachment)], 1)).toEqual([idOf(attachment)]);
  await reader.meaning.endIngestion();
  await recheck.index();
  const pending = [idOf(pendingRoom), idOf(attachment)];
  expect(await recheck.meaning.missing(dealId, pending, 1)).toEqual(pending);
  val(await publisher.backend.docs.attach(dealId, file));
  const cover = vi.spyOn(publisher.meaning, 'cover');
  await publisher.index();
  expect(cover).toHaveBeenCalledWith(dealId, expect.objectContaining({ completeListing: true }), expect.any(Number));
  const readerWindows = reader.windows().length;
  const needs = vi.spyOn(reader.meaning, 'needs');
  await reader.index();
  expect(needs).toHaveBeenCalledWith(dealId, idOf(attachment), expect.any(Number));
  expect(needs).toHaveBeenCalledWith(dealId, idOf(pendingRoom), expect.any(Number));
  expect(reader.windows()).toHaveLength(readerWindows);
  const recheckWindows = recheck.windows().length;
  const look = vi.spyOn(conversion, 'pdfLook');
  expect(val(await recheck.backend.docs.freshen!(dealId))).toBe('same');
  expect(look).not.toHaveBeenCalled();
  expect(recheck.windows()).toHaveLength(recheckWindows);
  expect(await recheck.meaning.missing(dealId, pending, 1)).toEqual([]);
});

it('keeps a suspended room recheck on its listing across two publishing scans', async () => {
  const vectorShare = path.join(tmp(), 'vectors');
  fs.mkdirSync(vectorShare);
  const reader = setup({ vectorShare });
  const publisher = setup({ vectorShare });
  await saveDeal(reader.backend, [reader.room]);
  await saveDeal(publisher.backend, []);
  for (let index = 0; index < 120; index++) {
    put(reader.room, `facility-${index}.pdf`, pdf(`Credit agreement ${index}`, 3));
  }
  const attachment = { name: 'Authorities.pdf', bytes: pdf('Signing authorities', 3) };
  const id = idOf(attachment.bytes);
  const encode = reader.encode.getMockImplementation()!;
  reader.encode.mockImplementation(async (model, kind, texts) => {
    if (texts.some((text) => text.startsWith('Signing authorities'))) throw new Error('Encoder interrupted');
    return encode(model, kind, texts);
  });
  val(await reader.backend.docs.attach(dealId, attachment));
  await reader.index();

  const lookup = reader.meaning.missing.bind(reader.meaning);
  let entered!: () => void;
  let resume!: () => void;
  const suspended = new Promise<void>((resolve) => { entered = resolve; });
  const resumed = new Promise<void>((resolve) => { resume = resolve; });
  const missing = vi.spyOn(reader.meaning, 'missing').mockImplementationOnce(async (...args) => {
    const ids = await lookup(...args);
    entered();
    await resumed;
    return ids;
  });
  const adopt = vi.spyOn(reader.meaning, 'adopt');
  const list = vi.spyOn(fs, 'readdirSync');
  const recheck = reader.docs.freshen!(dealId);
  try {
    await suspended;
    val(await publisher.backend.docs.attach(dealId, attachment));
    expect(val(await publisher.docs.freshen!(dealId))).toBe('same');

    const needsDocument = reader.meaning.needs.bind(reader.meaning);
    const skipAttachment = vi.spyOn(reader.meaning, 'needs').mockImplementation((deal, docId, pass) =>
      docId === id ? Promise.resolve(false) : needsDocument(deal, docId, pass));
    try {
      for (let scan = 0; scan < 2; scan++) {
        const before = list.mock.calls.filter(([folder]) => folder === vectorShare).length;
        put(reader.room, `supplement-${scan}.pdf`, pdf(`Supplement ${scan}`, 3));
        await reader.index();
        expect(list.mock.calls.filter(([folder]) => folder === vectorShare)).toHaveLength(before + 1);
      }
    } finally {
      skipAttachment.mockRestore();
    }
  } finally {
    resume();
    await recheck;
    await reader.docs.settled(dealId);
  }
  const [deal, , pass] = missing.mock.calls[0];
  expect(adopt).toHaveBeenCalledWith(deal, [id], pass);
  await expect(adopt.mock.results[0].value).resolves.toEqual([]);
});
