import { expected } from '../../src/domain/errors';
import { parseCited } from '../../src/domain/cite';
import { StandInService } from '../../src/backend/service';
import type { Unit } from '../../src/backend/citationUnits';

type Reply = Record<string, unknown>;

function object(value: unknown): value is Reply {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Upgrade scripted prose fixtures by their explicit annotations, never by punctuation. */
function paragraph(text: string): Unit[] {
  const units: Unit[] = [];
  let sentence = '';
  let refs: number[] = [];
  for (const token of parseCited(text)) {
    if (typeof token === 'string' && token.trim()) {
      if (refs.length) units.push({ sentence: sentence.trimEnd(), cites: refs });
      sentence = refs.length || units.length ? token.trimStart() : sentence + token;
      refs = [];
    } else if (typeof token === 'object' && 'cite' in token) {
      refs.push(token.cite);
    } else if (typeof token === 'object' && sentence.trim()) {
      units.push({ sentence: sentence.trimEnd(), absent: true });
      sentence = '';
      refs = [];
    }
  }
  if (sentence.trim()) {
    units.push(refs.length ? { sentence: sentence.trimEnd(), cites: refs } : { sentence, absent: true });
  }
  return units;
}

function field(reply: Reply, key: string): Reply {
  const value = reply[key];
  const paragraphs = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(paragraphs) || !paragraphs.every((part) => typeof part === 'string')) return reply;
  return { ...reply, [key]: paragraphs.flatMap((part) => part.split(/\r?\n[^\S\r\n]*\r?\n|\0/))
    .map(paragraph).filter((units) => units.length) };
}

export function citedFixtureReply(reply: Reply, prompt: string, system = ''): Reply {
  if (Array.isArray(reply.issues) && prompt.includes('List every issue')) {
    return { ...reply, issues: reply.issues.map((row) => object(row) ? field(row, 'body') : row) };
  }
  if (Array.isArray(reply.items)) {
    const items = reply.items.map((row) => object(row) && row.result === 'finding' ? field(row, 'body') : row);
    return { ...reply, items };
  }
  if (prompt.includes('Reassess this finding')) return field(reply, 'body');
  if (prompt.includes('Write up this risk')) return field(reply, 'paragraphs');
  const chat = system.includes('You work in turns')
    && !system.includes('Q&A log for responses already given')
    && !system.includes('Search the deal’s Q&A questions')
    && !system.includes('Give the requested ids as plain text');
  const passage = prompt.includes('Find what ') && prompt.includes('say about:');
  return chat || passage || prompt.includes('Draft a response to this question') ? field(reply, 'text') : reply;
}

/** The citation-aware model double emits wire units while existing fixture expectations stay renderer-facing. */
export class CitationModel extends StandInService {
  override async complete(...args: Parameters<StandInService['complete']>) {
    const raw = await super.complete(...args);
    const [{ prompt, system }] = args;
    const fence = /^(\s*```(?:json)?\s*)([\s\S]*?)(\s*```\s*)$/.exec(raw);
    let reply: unknown;
    try {
      reply = JSON.parse(fence?.[2] ?? raw);
    } catch (error) {
      expected(error, SyntaxError);
      return raw; // Tests can still send invalid JSON verbatim.
    }
    if (!object(reply)) return raw;
    const converted = citedFixtureReply(reply, prompt, system);
    if (converted === reply) return raw;
    const json = JSON.stringify(converted);
    return fence ? `${fence[1]}${json}${fence[3]}` : json;
  }
}
