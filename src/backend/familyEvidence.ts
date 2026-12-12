import path from 'node:path';
import type { DocLine, DocPlace, DocRecord, FileTimes, Stated } from './documents';
import { isGone, type Journal } from './documentJournal';
import { dateIn, withoutDates, writtenDates, type RoomDateOrder, type RoomDates } from './documentDates';
import { ATTACHED } from './roomPath';
import { readSmallXml, xmlChild } from './xmlStream';
import { noted } from '../ports/errorNotes';

type Disposition = 'used' | `excluded: ${string}`;
const placeFields = {
  folder: 'used', rel: 'used', name: 'used', times: 'used',
} satisfies Record<keyof DocPlace, Disposition>;

// Keep the evidence boundary exhaustive as shared record types grow.
export const evidenceFields = {
  doc: {
    ...placeFields,
    docId: 'used', hash: 'used', copies: 'used', size: 'used', pages: 'used', tracked: 'used', comments: 'used',
    notes: 'used', words: 'used', summary: 'used', keywords: 'used', stated: 'used', properties: 'used',
    via: 'excluded: conversion bookkeeping', readError: 'excluded: availability is checked locally',
    undescribed: 'excluded: description failure state', failedSends: 'excluded: send failure state',
  } satisfies Record<keyof DocRecord, Disposition>,
  line: {
    folder: 'used', rel: 'used', name: 'used', created: 'used', modified: 'used', at: 'used',
    docId: 'used', hash: 'used', size: 'used', pages: 'used', tracked: 'used', comments: 'used',
    notes: 'used', words: 'used', summary: 'used', keywords: 'used', stated: 'used', properties: 'used',
    left: 'used',
    pc: 'excluded: observation key only', v: 'excluded: journal format', order: 'excluded: replay bookkeeping',
    via: 'excluded: conversion bookkeeping', readError: 'excluded: availability is checked locally',
    tried: 'excluded: description retry state', failedSend: 'excluded: send failure state',
    sentOk: 'excluded: send failure reset', read: 'excluded: folder-read bookkeeping',
    shut: 'excluded: handled by the access boundary', opened: 'excluded: handled by the access boundary',
  } satisfies Record<keyof DocLine, Disposition>,
  place: placeFields,
  times: { created: 'used', modified: 'used' } satisfies Record<keyof FileTimes, Disposition>,
  stated: { page: 'used', quote: 'used' } satisfies Record<keyof Stated, Disposition>,
};

type EvidenceRecord = Pick<DocRecord, {
  [Field in keyof typeof evidenceFields.doc]: typeof evidenceFields.doc[Field] extends 'used' ? Field : never;
}[keyof DocRecord]>;

type EvidenceJournal = Pick<Journal, 'sight'> & { closed: { has(docId: string): boolean } };

function orderingDate(value: string | undefined, order: RoomDates) {
  if (!value) return undefined;
  const pdf = /^D:(\d{4})(\d{2})(\d{2})/.exec(value);
  const text = pdf ? `${pdf[1]}-${pdf[2]}-${pdf[3]}` : value;
  return dateIn(text, order)?.date;
}

/**
 * #2098 The moment a file property was written, in UTC, when the property gives a time and a zone. A value without
 * both has no moment, so revisions saved on one day are ordered only by values that carry a time.
 */
export function orderingMoment(value: string | undefined) {
  if (!value) return undefined;
  const pdf = /^D:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(Z|[+-]\d{2}'\d{2}'?)$/.exec(value);
  const zone = pdf?.[7].replace(/'/gu, ':').replace(/:$/u, '');
  const text = pdf ? `${pdf[1]}-${pdf[2]}-${pdf[3]}T${pdf[4]}:${pdf[5]}:${pdf[6]}${zone}` : value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/u.test(text)) return undefined;
  const time = new Date(text).getTime();
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

const CORE = 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties';
const DC = 'http://purl.org/dc/elements/1.1/';
const TERMS = 'http://purl.org/dc/terms/';

function metadataOf(properties: DocRecord['properties']) {
  let root: ReturnType<typeof readSmallXml> | undefined;
  const core = properties?.['docProps/core.xml'];
  if (core) {
    try {
      root = readSmallXml(core);
    } catch (error) {
      noted(error, 'reading stored Office core properties for family evidence');
    }
  }
  const coreText = (namespace: string, name: string) => xmlChild(root, namespace, name)?.text;
  return {
    title: coreText(DC, 'title') ?? properties?.Title,
    subject: coreText(DC, 'subject') ?? properties?.Subject,
    keywords: coreText(CORE, 'keywords') ?? properties?.Keywords,
    description: coreText(DC, 'description'),
    author: coreText(DC, 'creator') ?? properties?.Author,
    lastSavedBy: coreText(CORE, 'lastModifiedBy'),
    created: coreText(TERMS, 'created') ?? properties?.CreationDate,
    modified: coreText(TERMS, 'modified') ?? properties?.ModDate,
  };
}

function placeComponents(place: DocPlace): string[] {
  if (place.folder === ATTACHED) return [place.name];
  const folders = place.folder.split(/[\\/]/).filter(Boolean);
  const relative = place.rel.split(/[\\/]/).slice(0, -1);
  return [...folders, ...relative, place.name];
}

const placesOf = (doc: DocRecord): DocPlace[] => [doc, ...(doc.copies ?? [])];

function componentEvidence(name: string, order: RoomDates) {
  const date = dateIn(name, order);
  return {
    name, date: date?.date,
    withoutDate: date?.withoutDate ?? name,
  };
}

export type Evidence = NonNullable<ReturnType<typeof evidenceOf>>;

/** The access check uses the existing closed-family view, including its readable attachment exception. */
export function evidenceOf(doc: DocRecord, journal: EvidenceJournal, roomOrder: RoomDates) {
  if (journal.closed.has(doc.docId)) return null;
  const { docId, hash, folder, rel, name, times, copies, size, pages, tracked, comments, notes,
    words, summary, keywords, stated, properties } = doc;
  const record: EvidenceRecord = { docId, hash, folder, rel, name, times, copies, size, pages, tracked, comments,
    notes, words, summary, keywords, stated, properties };
  const metadata = metadataOf(properties);
  const { lastCompactYear } = roomOrder;
  return {
    ...record,
    places: placesOf(doc).map((place) => ({
      components: placeComponents(place).map((component) => componentEvidence(component, roomOrder)),
      stem: withoutDates(path.parse(place.name).name, lastCompactYear),
    })),
    versionWithoutDates: stated?.version && withoutDates(stated.version.quote, lastCompactYear),
    extension: path.extname(name),
    statedDate: orderingDate(stated?.date?.quote, roomOrder),
    metadata: { ...metadata, created: orderingDate(metadata.created, roomOrder),
      modified: orderingDate(metadata.modified, roomOrder),
      createdAt: orderingMoment(metadata.created), modifiedAt: orderingMoment(metadata.modified) },
    firstSeen: [...journal.sight.get(docId)?.firstSeen ?? []],
    gone: isGone(journal.sight, docId),
  };
}

type DateSupport = { mdy?: string; dmy?: string; corroborated: Set<RoomDateOrder> };

function observedMonths(places: DocPlace[]): Set<string> {
  const months = new Set<string>();
  for (const place of places) {
    for (const { created, modified } of Object.values(place.times ?? {})) {
      for (const time of [created, modified]) {
        if (time === undefined) continue;
        const date = new Date(time);
        if (Number.isFinite(date.getTime())) months.add(date.toISOString().slice(0, 7));
      }
    }
  }
  return months;
}

function dateSupport(doc: DocRecord, lastCompactYear: number | null) {
  const support = new Map<string, DateSupport>();
  function add(text: string | undefined, months: Set<string>) {
    if (text === undefined) return;
    for (const { mdy, dmy } of writtenDates(text, lastCompactYear)) {
      if (mdy === dmy) continue;
      const key = `${mdy ?? ''}/${dmy ?? ''}`;
      const vote = support.get(key) ?? { mdy, dmy, corroborated: new Set<RoomDateOrder>() };
      support.set(key, vote);
      if (!mdy || !dmy) continue;
      if (months.has(mdy.slice(0, 7))) vote.corroborated.add('mdy');
      if (months.has(dmy.slice(0, 7))) vote.corroborated.add('dmy');
    }
  }

  const places = placesOf(doc);
  for (const place of places) {
    const months = observedMonths([place]);
    for (const component of placeComponents(place)) add(component, months);
  }
  const months = observedMonths(places);
  const { title, subject, keywords, description } = metadataOf(doc.properties);
  for (const text of [doc.stated?.date?.quote, title, subject, keywords, description]) add(text, months);
  return support.values();
}

type DealSnapshot = Pick<Journal, 'docs' | 'lastOrder'>;
const roomOrders = new WeakMap<DealSnapshot, { dates: RoomDates; lastOrder: number }>();

/** Task 8 measures this provisional weighting and deduplication of the room's date evidence. */
export function roomDateOrder(deal: DealSnapshot): RoomDates {
  const cached = roomOrders.get(deal);
  if (cached && cached.lastOrder === deal.lastOrder) return cached.dates;
  // A replayed deal uses its shared observation year rather than a PC's own clock.
  const lastCompactYear = Number.isFinite(deal.lastOrder) ? new Date(deal.lastOrder).getUTCFullYear() + 1 : null;
  let written = 0;
  let corroborated = 0;
  for (const doc of deal.docs.values()) {
    for (const vote of dateSupport(doc, lastCompactYear)) {
      if (!vote.mdy || !vote.dmy) written += vote.mdy ? 1 : -1;
      else if (vote.corroborated.size === 1) corroborated += vote.corroborated.has('mdy') ? 1 : -1;
    }
  }
  const order: RoomDateOrder = (written || corroborated) < 0 ? 'dmy' : 'mdy';
  const dates = { order, lastCompactYear };
  roomOrders.set(deal, { dates, lastOrder: deal.lastOrder });
  return dates;
}
