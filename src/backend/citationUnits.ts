import { CITATION_MARKER, citationSourceProblem, renderCited } from '../domain/cite';
import type { Source } from '../domain/model';
import { fail, failureText, ok, type Result } from '../domain/result';
import { asData } from './documentData';
import { isObject, list, prose } from './lenient';

export type Unit = { sentence: string } & ({ cites: number[] } | { absent: true });

const activeMarker = new RegExp(CITATION_MARKER);
const invalidUnit = (path: string, why: string) => fail({ kind: 'invalid', message: `${path} ${why}.` });

function readUnit(value: unknown, count: number, path: string): Result<Unit> {
  if (!isObject(value) || typeof value.sentence !== 'string' || !value.sentence.trim()) {
    return invalidUnit(path, 'needs a non-blank sentence');
  }
  const { sentence, cites, absent } = value;
  if (activeMarker.test(sentence)) return invalidUnit(path, 'has an inline marker; put attached numbers in cites');
  if (!('cites' in value) && absent === true) return ok({ sentence, absent: true });
  if ('absent' in value || !Array.isArray(cites) || !cites.length) {
    return invalidUnit(path, 'needs exactly one of non-empty cites or absent: true');
  }
  for (const ref of cites) {
    if (!Number.isSafeInteger(ref) || ref < 1 || ref > count) {
      return invalidUnit(path, `needs source numbers from 1 to ${count}`);
    }
  }
  return ok({ sentence, cites });
}

export function readCitationUnits(value: unknown, sourceCount: number, key = 'text'): Result<Unit[][]> {
  if (!Array.isArray(value)) return invalidUnit(key, 'needs an array of paragraphs');
  const paragraphs: Unit[][] = [];
  for (const [index, paragraph] of value.entries()) {
    const path = `${key}[${index}]`;
    if (!Array.isArray(paragraph) || !paragraph.length) return invalidUnit(path, 'needs at least one unit');
    const units: Unit[] = [];
    for (const [position, item] of paragraph.entries()) {
      const unit = readUnit(item, sourceCount, `${path}[${position}]`);
      if (!unit.ok) return unit;
      units.push(unit.value);
    }
    paragraphs.push(units);
  }
  return ok(paragraphs);
}

export function unitProblems(paragraphs: Unit[][], sources: readonly (Source | undefined)[], key = 'text'): string[] {
  const problems: string[] = [];
  for (const [index, paragraph] of paragraphs.entries()) {
    for (const [position, unit] of paragraph.entries()) {
      if (!('cites' in unit)) continue;
      const missing = [...new Set(unit.cites)].map((ref) => citationSourceProblem(sources[ref - 1], ref));
      const details = missing.filter(Boolean).join(', ');
      if (details) problems.push(`${key}[${index}][${position}] has incomplete citations (${details}).`);
    }
  }
  return problems;
}

export function renderUnitParagraphs(paragraphs: Unit[][]): string[] {
  return paragraphs.map((paragraph) => paragraph.map((unit) => {
    const atoms = 'cites' in unit ? unit.cites.map((cite) => ({ cite })) : [{ absent: true as const }];
    return [unit.sentence, ...atoms.map((atom) => renderCited([atom]))].join(' ');
  }).join(' '));
}

export const renderUnits = (paragraphs: Unit[][], separator = '\n\n'): string =>
  renderUnitParagraphs(paragraphs).join(separator);

export const UNIT_SHAPE = '[[{"sentence": "Supported sentence.", "cites": [1]}, '
  + '{"sentence": "Unsupported sentence.", "absent": true}]]';

export const UNIT_RULE = 'Use one array per paragraph and one object per sentence, with "sentence" as plain text. '
  + 'Give non-empty "cites" with one-based source numbers, or "absent": true when unsupported. Do not write markers.';

export const replyUnits = (reply: Record<string, unknown>, key: string) =>
  readCitationUnits(reply[key], list(reply.sources).length, key);

export function unitParagraphs(reply: Record<string, unknown>, key: string): string[] {
  const parsed = replyUnits(reply, key);
  return parsed.ok ? renderUnitParagraphs(parsed.value) : [];
}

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

/** Empty lists are the explicit no-result reply, not a stand-in for an unusable passage. */
export function passageShapeProblem(reply: Record<string, unknown>): string | null {
  const units = replyUnits(reply, 'text');
  if (!units.ok) return failureText(units.error);
  return units.value.length || (Array.isArray(reply.sources) && !reply.sources.length)
    ? null : 'Give passages or empty lists.';
}

/** Nested unit keys are not top-level reply fields. Other document reads keep their own shapes. */
export function readReplyKeys(kind: string, shape: string, key?: string): string[] {
  if (kind === 'draft') return ['status', 'text', 'sources', 'reused', 'need'];
  if (key || kind === 'search') return [key ?? 'text', 'sources', 'need'];
  return [...shape.matchAll(/"([a-z]+)":/g)].map((match) => match[1]).concat('need');
}

/**
 * A chat answer's paragraphs. A reply not in unit shape is sent back once (`correction`); after that, or when the
 * reply ends the run, it is kept as the model wrote it, so an answer is never dropped for its shape.
 */
export function answerUnits(
  reply: Record<string, unknown>, plain: boolean, keepAsWritten: boolean,
): { correction: string } | { paragraphs: string[]; parsed: boolean } {
  const parsed = plain ? null : replyUnits(reply, 'text');
  if (parsed?.ok) return { parsed: true, paragraphs: renderUnitParagraphs(parsed.value) };
  if (parsed && !keepAsWritten) {
    const reason = failureText(parsed.error);
    return { correction: `Put the whole answer right. ${reason}\nYour reply:\n${asData(JSON.stringify(reply))}` };
  }
  return { parsed: false, paragraphs: prose(list(reply.text).map(writtenParagraph)) };
}

/** A paragraph as the model wrote it, a string or the sentences of its units, whatever else they lack. */
const writtenParagraph = (paragraph: unknown): string =>
  typeof paragraph === 'string' ? paragraph
    : list(paragraph).map((unit) => isObject(unit) && typeof unit.sentence === 'string' ? unit.sentence : '').join(' ');

/** Paragraphs of units, whose shape `readCitationUnits` checks: not a list of text members to check as strings. */
export const isUnitList = (value: unknown): boolean =>
  Array.isArray(value) && value.length > 0 && value.every(Array.isArray);
