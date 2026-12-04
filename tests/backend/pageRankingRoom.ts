/**
 * A seeded data room at deal scale for the page ranking: mostly short documents and a few long agreements, each long
 * one with a contents page that lists topics. Each query asks for words found together on one page of one long
 * agreement (whose contents page lists them too); short documents repeat the words, and other long agreements use them
 * on many pages.
 */
import { indexWords } from '../../src/backend/words';

export interface RoomDoc { id: string; name: string; pages: string[] }
export interface RoomQuery { kind: 'single' | 'two' | 'four'; text: string; target: string }
export interface Room { docs: RoomDoc[]; queries: RoomQuery[] }

export function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** pseudo-words the index keeps whole (not filler, not folded as plurals) */
export function vocabulary(rand: () => number, size: number): string[] {
  const seen = new Set<string>();
  while (seen.size < size) {
    let word = '';
    for (let i = 0, n = 2 + Math.floor(rand() * 3); i < n; i++) {
      word += 'bdfghklmnprtvz'[Math.floor(rand() * 14)] + 'aeiou'[Math.floor(rand() * 5)];
    }
    if (indexWords(word).join() === word) seen.add(word);
  }
  return [...seen];
}

/** the words of a room: common ones, drawn with a Zipf curve, and the topics the queries ask about */
function wordSource(rand: () => number) {
  const words = vocabulary(rand, 3600);
  const common = words.slice(0, 3000);
  const weight = common.map((_, i) => 1 / (i + 1));
  const total = weight.reduce((sum, w) => sum + w, 0);
  const zipf = () => {
    let x = rand() * total;
    return common.find((_, i) => (x -= weight[i]) <= 0) ?? common[0];
  };
  return { common, topics: words.slice(3000), zipf };
}

export function buildRoom(seed: number, documents = 1000, longShare = 0.05): Room {
  const rand = random(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(rand() * items.length)];
  const { common, topics, zipf } = wordSource(rand);
  const longCount = Math.round(documents * longShare);
  const docs = Array.from({ length: documents }, (_, i) => {
    const pageCount = i < longCount ? 150 + Math.floor(rand() * 151) : 1 + Math.floor(rand() * 6);
    const pages = Array.from({ length: pageCount }, () => Array.from({ length: 80 + Math.floor(rand() * 420) }, zipf));
    return { name: `Agreement ${i}.pdf`, pages };
  });
  const somePage = (doc: number) => Math.floor(rand() * docs[doc].pages.length);
  const insert = (doc: number, page: number, add: string[]) => {
    for (const word of add) docs[doc].pages[page].splice(Math.floor(rand() * docs[doc].pages[page].length), 0, word);
  };
  for (let i = 0; i < longCount; i++) docs[i].pages[1] = Array.from({ length: 30 }, () => pick(topics));
  /** rivals of a clause: short documents that repeat its words, other long agreements using them on many pages */
  const addRivals = (terms: string[], target: number) => {
    for (let k = 0; k < 3; k++) {
      const short = longCount + Math.floor(rand() * (documents - longCount));
      for (let r = 0; r < 5; r++) insert(short, somePage(short), [pick(terms)]);
    }
    for (let k = 0; k < 2; k++) {
      const other = (target + 1 + Math.floor(rand() * (longCount - 1))) % longCount;
      for (let p = 2; p < docs[other].pages.length; p++) if (rand() < 0.25) insert(other, p, [pick(terms)]);
    }
  };
  const kinds = [['single', 1], ['two', 2], ['four', 4]] as const;
  const clauseQuery = (n: number): RoomQuery => {
    const [kind, size] = kinds[n % 3];
    const target = n % longCount;
    const rare = Array.from({ length: Math.min(size, 2) }, () => pick(topics));
    const terms = size === 4 ? [pick(common.slice(100, 300)), pick(common.slice(300, 600)), ...rare] : rare;
    insert(target, 2 + Math.floor(rand() * (docs[target].pages.length - 2)), terms);
    insert(target, 1, terms);
    addRivals(terms, target);
    return { kind, text: terms.join(' '), target: `d${target}` };
  };
  const queries = Array.from({ length: 90 }, (_, n) => clauseQuery(n));
  // the topic words are in use all over the room, as defined terms are: 30 documents each
  for (const topic of topics) {
    for (let k = 0; k < 30; k++) {
      const doc = Math.floor(rand() * documents);
      insert(doc, somePage(doc), [topic]);
    }
  }
  return { docs: docs.map((d, i) => ({ id: `d${i}`, name: d.name, pages: d.pages.map((p) => p.join(' ')) })), queries };
}
