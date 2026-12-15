import { CITATION_MARKER, citationSourceProblem, renderCited } from '../domain/cite';
import type { Source } from '../domain/model';
import { isObject, list, prose } from './lenient';

export type LenientUnit = { sentence: string; cites: number[]; absent?: true; raw?: true };

const activeMarker = new RegExp(CITATION_MARKER);

function readUnit(item: unknown, path: string, problems: string[]): LenientUnit {
  const { sentence: text = item, cites: given, absent } = isObject(item) ? item : {};
  const sentence = typeof text === 'string' ? text : '';
  const numbers = Array.isArray(given) ? given : [];
  const cites = numbers.filter((ref): ref is number =>
    typeof ref === 'number' && Number.isSafeInteger(ref) && ref > 0);
  if (!sentence.trim()) problems.push(`${path} needs a non-blank sentence.`);
  if (activeMarker.test(sentence)) problems.push(`${path} has an inline marker; put attached numbers in cites.`);
  const cited = cites.length > 0 && cites.length === numbers.length && absent === undefined;
  const unsupported = absent === true && given === undefined;
  if (!cited && !unsupported) problems.push(`${path} needs exactly one of non-empty cites or absent: true.`);
  return { sentence, cites, ...(absent === true && { absent }), ...(typeof item === 'string' && { raw: true }) };
}

/** Keep readable prose and let fit diagnose positive source numbers outside the source list (#2246). */
export function readUnits(value: unknown, key = 'text') {
  const problems: string[] = [];
  if (!Array.isArray(value)) problems.push(`${key} needs an array of paragraphs.`);
  const paragraphs = list(value).map((paragraph, index) => {
    if (!Array.isArray(paragraph) || !paragraph.length) problems.push(`${key}[${index}] needs at least one unit.`);
    return list(paragraph);
  });
  const units = paragraphs.map((paragraph, index) => paragraph.map((item, position) =>
    readUnit(item, `${key}[${index}][${position}]`, problems)));
  return { units, problems };
}

export function unitProblems(
  paragraphs: LenientUnit[][], sources: readonly (Source | undefined)[], key = 'text',
): string[] {
  const problems: string[] = [];
  for (const [index, paragraph] of paragraphs.entries()) {
    for (const [position, unit] of paragraph.entries()) {
      const missing = [...new Set(unit.cites)].map((ref) => citationSourceProblem(sources[ref - 1], ref));
      const details = missing.filter(Boolean).join(', ');
      if (details) problems.push(`${key}[${index}][${position}] has incomplete citations (${details}).`);
    }
  }
  return problems;
}

export function renderUnitParagraphs(paragraphs: LenientUnit[][]): string[] {
  return prose(paragraphs.map((paragraph) => paragraph.map(({ sentence, cites, absent }) => {
    const markers = cites.map((cite) => renderCited([{ cite }]));
    if (absent) markers.push(renderCited([{ absent }]));
    return [sentence, ...markers].filter(Boolean).join(' ');
  }).filter(Boolean).join(' ')));
}

export const renderUnits = (paragraphs: LenientUnit[][], separator = '\n\n'): string =>
  renderUnitParagraphs(paragraphs).join(separator);

export const UNIT_SHAPE = '[[{"sentence": "Supported sentence.", "cites": [1]}, '
  + '{"sentence": "Unsupported sentence.", "absent": true}]]';

export const UNIT_RULE = 'Use one array per paragraph and one object per sentence, with "sentence" as plain text. '
  + 'Give non-empty "cites" with one-based source numbers, or "absent": true when unsupported. Do not write markers.';

export const UNIT_SCHEMA = {
  type: 'array',
  items: {
    type: 'array',
    minItems: 1,
    items: {
      type: 'object',
      properties: {
        sentence: { type: 'string' },
        cites: { type: 'array', minItems: 1, items: { type: 'integer', minimum: 1 } },
        absent: { type: 'boolean', enum: [true] },
      },
      required: ['sentence'],
      oneOf: [{ required: ['cites'] }, { required: ['absent'] }],
    },
  },
};

/** Nested unit keys are not top-level reply fields. Other document reads keep their own shapes. */
export function readReplyKeys(kind: string, shape: string, key?: string): string[] {
  if (kind === 'draft') return ['status', 'text', 'sources', 'reused', 'need', 'ranges'];
  if (kind === 'search') return ['text', 'sources', 'need'];
  if (kind === 'keyinfo') return ['parties', 'operations', 'need', 'ranges'];
  if (key) return [key, 'sources', 'need', 'ranges'];
  return [...shape.matchAll(/"([a-z]+)":/g)].map((match) => match[1]).concat('need', 'ranges');
}

/** Only these prose fields can hold paragraphs of sentence units (#2246). */
export const isUnitList = (field: string, value: unknown): boolean =>
  ['text', 'body', 'paragraphs'].includes(field) && Array.isArray(value) && value.length > 0
  && value.every((paragraph) => typeof paragraph === 'string'
    || (isObject(paragraph) && typeof paragraph.sentence === 'string')
    || (Array.isArray(paragraph) && paragraph.every((unit) => typeof unit === 'string' || isObject(unit))));
