import { chained } from '../domain/errors';
import { DRAWING, inNamespace, PRESENTATION, WORD, type Namespace } from './ooxmlNames';
import { readXml, type XmlNode, type XmlTag, xmlAttribute } from './xmlStream';

const TRACKED = new Set([
  'ins', 'del', 'moveFrom', 'moveTo', 'rPrChange', 'pPrChange',
  'tblPrChange', 'trPrChange', 'tcPrChange', 'sectPrChange', 'cellIns', 'cellDel',
]);

interface BodyKind {
  root: Namespace;
  text: Namespace;
}

export const wordBody = { root: WORD, text: WORD };
export const slideBody = { root: PRESENTATION, text: DRAWING };

function runSeparator(local: string, parent: string | undefined, wordBodyText: boolean): string | undefined {
  if (local === 'tab' && parent !== 'tabLst' && parent !== 'tabs') return wordBodyText ? ' ' : '\t';
  if (local === 'br' || local === 'cr') return '\n';
}

/** Word run characters are encoded as elements rather than as text (evidence projection audit). */
function wordRunCharacter(tag: XmlTag): string | undefined {
  if (tag.local === 'noBreakHyphen') return '\u2011';
  if (tag.local === 'softHyphen') return '\u00AD';
  if (tag.local !== 'sym') return;
  // Keep the encoded character. Its glyph depends on the document's font.
  const value = xmlAttribute(tag, tag.uri, 'char');
  if (value && /^[0-9a-f]{4}$/i.test(value)) return String.fromCharCode(Number.parseInt(value, 16));
}

function isHiddenChange(namespace: Namespace, local: string): boolean {
  return namespace === WORD && (local === 'del' || local === 'moveFrom');
}

function checkBodyRoot(depth: number, uri: string, root: Namespace | undefined): void {
  if (depth === 1 && root && !inNamespace(uri, root)) throw new Error(`Unknown Office namespace: ${uri}`);
}

/** Read Word as accepted and keep both AlternateContent branches (#426). */
function bodyEvents(namespace: Namespace, root?: Namespace) {
  const stack: XmlTag[] = [];
  let hiddenAt = 0;
  let textAt = 0;
  let tracked = 0;
  const words: string[] = [];
  // Word body tabs are spaces for both indexing and quote checks. Annotations retain the tab.
  const wordBodyText = root === WORD;
  return {
    open(tag: XmlTag) {
      const { local, uri } = tag;
      const parent = stack.at(-1)?.local;
      const depth = stack.push(tag);
      checkBodyRoot(depth, uri, root);
      if (!inNamespace(uri, namespace)) return;
      if (namespace === WORD && TRACKED.has(local)) tracked++;
      if (hiddenAt) return;
      if (isHiddenChange(namespace, local)) {
        hiddenAt = depth;
        return;
      }
      if (local === 't') textAt = depth;
      const character = namespace === WORD && parent === 'r' ? wordRunCharacter(tag) : undefined;
      const separator = character ?? runSeparator(local, parent, wordBodyText);
      if (separator !== undefined) words.push(separator);
    },
    close({ uri, local }: XmlTag) {
      const depth = stack.length;
      if (!hiddenAt && local === 'p' && inNamespace(uri, namespace)) words.push('\n');
      if (hiddenAt === depth) hiddenAt = 0;
      if (textAt === depth) textAt = 0;
      stack.pop();
    },
    text(value: string) {
      if (textAt && !hiddenAt) words.push(value);
    },
    result() {
      const text = words.join('');
      return { text: wordBodyText ? text.replace(/[ \t]+\n/g, '\n') : text, tracked };
    },
  };
}

export function readOfficeBody(xml: string, part: string, kind: BodyKind) {
  const events = bodyEvents(kind.text, kind.root);
  try {
    readXml(xml, events);
  } catch (error) {
    throw chained(`Reading ${part}`, error);
  }
  return events.result();
}

/** Annotation structure selects a subtree, then uses the same text events as the body reader. */
export function annotationText(node: XmlNode | undefined, namespace: Namespace): string {
  const events = bodyEvents(namespace);
  const walk = (node: XmlNode) => {
    events.open(node.tag);
    events.text(node.text);
    for (const child of node.children) walk(child);
    events.close(node.tag);
  };
  if (node) walk(node);
  return events.result().text.replace(/\n$/, '');
}
