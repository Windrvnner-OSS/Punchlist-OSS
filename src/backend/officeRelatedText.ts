import { chained } from '../domain/errors';
import { CHART, DIAGRAM, DRAWING, inNamespace } from './ooxmlNames';
import { relationships, relationshipsPart, type PartLink } from './ooxmlPackage';
import { readXml, type XmlTag, xmlAttribute } from './xmlStream';

const CHART_EX = 'http://schemas.microsoft.com/office/drawing/2014/chartex';
const RELATED = new Set(['chart', 'chartEx', 'diagramData']);
const CHART_LABEL = new Set(['title', 'tx', 'cat', 'serTx']);
const CHART_CACHE = new Set(['strCache', 'numCache', 'multiLvlStrCache', 'strLit', 'numLit']);

type Parts = ReadonlyMap<string, Buffer>;

const partXml = (parts: Parts, name: string) => parts.get(name)?.toString('utf8');

function labelText({ uri, local }: XmlTag, ancestors: string[]): boolean {
  const parent = ancestors.at(-1);
  if (inNamespace(uri, DRAWING)) return local === 't';
  if (uri === CHART_EX) {
    return (local === 'v' && parent === 'txData') || (local === 'pt' && ancestors.includes('categoryDimension'));
  }
  return inNamespace(uri, CHART) && local === 'v' && (parent === 'tx'
    || (ancestors.some((name) => CHART_LABEL.has(name)) && ancestors.some((name) => CHART_CACHE.has(name))));
}

function chartAncestor(tag: XmlTag): string {
  const { uri, local } = tag;
  if (uri === CHART_EX) {
    const dimension = local === 'strDim' || local === 'numDim';
    return dimension && xmlAttribute(tag, '', 'type') === 'cat' ? 'categoryDimension' : local;
  }
  return inNamespace(uri, CHART) ? local : '';
}

function drawingParagraph(words: string[]) {
  let start = 0;
  let hasText = false;
  return {
    open() {
      start = words.length;
      hasText = false;
    },
    text(value: string) {
      if (value.length) hasText = true;
    },
    close() {
      // Formatting-only paragraphs such as c:txPr do not add display text (#430).
      if (hasText) words.push('\n');
      else words.length = start;
    },
  };
}

/** Keep display labels, not chart formulas or series values (#430). */
function chartText(xml: string, kind: string): string {
  const ancestors: string[] = [];
  const words: string[] = [];
  const paragraph = drawingParagraph(words);
  let capture = 0;
  readXml(xml, {
    open: (tag) => {
      const { uri, local } = tag;
      if (!ancestors.length) validateRoot(uri, local, kind);
      if (labelText(tag, ancestors)) capture = ancestors.length + 1;
      ancestors.push(chartAncestor(tag));
      if (!inNamespace(uri, DRAWING)) return;
      if (local === 'p') paragraph.open();
      if (local === 'br') words.push('\n');
    },
    text: (text) => {
      if (!capture) return;
      words.push(text);
      paragraph.text(text);
    },
    close: ({ uri, local }) => {
      if (ancestors.length === capture) {
        if (!inNamespace(uri, DRAWING)) words.push('\n');
        capture = 0;
      }
      if (inNamespace(uri, DRAWING) && local === 'p') paragraph.close();
      ancestors.pop();
    },
  });
  return words.join('');
}

function validateRoot(uri: string, local: string, kind: string) {
  const valid = kind === 'diagramData' ? local === 'dataModel' && inNamespace(uri, DIAGRAM)
    : local === 'chartSpace' && (kind === 'chartEx' ? uri === CHART_EX : inNamespace(uri, CHART));
  if (!valid) throw new Error(`Unexpected ${kind} root: {${uri}}${local}`);
}

export function linkedOfficeParts(parts: Parts, owner: string): PartLink[] {
  const links = relationships(partXml(parts, relationshipsPart(owner)), owner);
  return [...links.values()].filter(({ type }) => RELATED.has(type));
}

/** Keep linked text in the owning document or slide unit (#430). */
export function relatedOfficeText(parts: Parts, links: PartLink[]): string {
  return links.map(({ type, target }) => {
    const xml = partXml(parts, target);
    if (xml === undefined) throw new Error(`Missing Office part ${target}`);
    try {
      return chartText(xml, type);
    } catch (error) {
      throw chained(`Reading linked Office part ${target}`, error);
    }
  }).join('');
}
