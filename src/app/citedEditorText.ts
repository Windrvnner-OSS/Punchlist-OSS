/** Lines the browser may make of its own when text is typed or dropped: each starts a new line. */
const LINE_ELEMENTS = new Set(['DIV', 'P']);

/** The stored form of what the editor (or part of it) holds: its words, a tag as its marker, a line break as "\n". */
export function editorText(root: Node): string {
  let out = '';
  for (const node of Array.from(root.childNodes)) out += nodeText(node);
  return out;
}

function nodeText(node: Node): string {
  if (node.nodeType === node.TEXT_NODE) return node.nodeValue ?? '';
  if (node.nodeType !== node.ELEMENT_NODE) return '';
  const element = node as HTMLElement;
  if (element.dataset.marker) return element.dataset.marker;
  if (element.tagName === 'BR') return '\n';
  const inner = editorText(element);
  return LINE_ELEMENTS.has(element.tagName) ? `\n${inner}` : inner;
}

/** Words from a disposable HTML clipboard document when the clipboard has no plain text. */
export function clipboardBodyText(page: Document): string {
  for (const code of Array.from(page.querySelectorAll('script, style'))) code.remove();
  return page.body.textContent ?? '';
}
