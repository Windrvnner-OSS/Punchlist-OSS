import { SaxesParser, type SaxesTagNS } from 'saxes';
import { inNamespace, type Namespace } from './ooxmlNames';

export type XmlTag = SaxesTagNS;

interface XmlHandlers {
  open?: (tag: XmlTag, position: number) => void;
  close?: (tag: XmlTag, position: number) => void;
  start?: (position: number) => void;
  text?: (value: string) => void;
}

/** Parse by expanded names without retaining the document. */
export function readXml(text: string, handlers: XmlHandlers): void {
  const parser = new SaxesParser({ xmlns: true });
  if (handlers.start) parser.on('opentagstart', () => handlers.start?.(parser.position));
  if (handlers.open) parser.on('opentag', (tag) => handlers.open?.(tag, parser.position));
  if (handlers.close) parser.on('closetag', (tag) => handlers.close?.(tag, parser.position));
  if (handlers.text) {
    parser.on('text', handlers.text);
    parser.on('cdata', handlers.text);
  }
  parser.write(text).close();
}

export function xmlAttribute(tag: XmlTag, uri: string, local: string): string | undefined {
  return Object.values(tag.attributes).find((attribute) => attribute.uri === uri && attribute.local === local)?.value;
}

export interface XmlNode {
  tag: XmlTag;
  children: XmlNode[];
  text: string;
}

/** Retain structure for small metadata parts only. */
export function readSmallXml(text: string): XmlNode {
  const stack: XmlNode[] = [];
  let root: XmlNode | undefined;
  readXml(text, {
    open: (tag) => {
      const node = { tag, children: [], text: '' };
      const parent = stack.at(-1);
      if (parent) parent.children.push(node);
      else root = node;
      stack.push(node);
    },
    close: () => stack.pop(),
    text: (value) => {
      const node = stack.at(-1);
      if (node) node.text += value;
    },
  });
  if (!root) throw new Error('XML has no root element');
  return root;
}

export function namedXml(node: XmlNode, namespace: Namespace | string, local: string): boolean {
  return node.tag.local === local && inNamespace(node.tag.uri, namespace);
}

export function xmlChildren(node: XmlNode | undefined, namespace: Namespace | string, local: string): XmlNode[] {
  return node?.children.filter((child) => namedXml(child, namespace, local)) ?? [];
}

export function xmlChild(node: XmlNode | undefined, namespace: Namespace | string, local: string): XmlNode | undefined {
  return node?.children.find((child) => namedXml(child, namespace, local));
}

export function* xmlDescendants(node: XmlNode, namespace: Namespace | string, local: string): Generator<XmlNode> {
  for (const child of node.children) {
    if (namedXml(child, namespace, local)) yield child;
    yield* xmlDescendants(child, namespace, local);
  }
}
