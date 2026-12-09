import path from 'node:path';
import { inNamespace, OFFICE_REL, PACKAGE_REL, PACKAGE_TYPES, PRESENTATION, SPREADSHEET } from './ooxmlNames';
import { namedXml, readSmallXml, xmlAttribute, xmlChild, xmlChildren, type XmlTag } from './xmlStream';

export const WORKBOOK_PART = 'xl/workbook.xml';
export const PRESENTATION_PART = 'ppt/presentation.xml';
export const relationshipsPart = (part: string): string =>
  path.posix.join(path.posix.dirname(part), '_rels', path.posix.basename(part) + '.rels');

export const CONTENT_TYPES_PART = '[Content_Types].xml';
export const SLIDE_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml';

/**
 * The part names declared with `contentType`, an Override by part name first, else the Default for the extension,
 * as the Open Packaging Conventions resolve a part's type (#426).
 */
export function partsOfContentType(typesXml: string | undefined, names: Iterable<string>, contentType: string) {
  if (typesXml === undefined) return [];
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  for (const { tag } of readSmallXml(typesXml).children) {
    if (tag.uri !== PACKAGE_TYPES) continue;
    const type = xmlAttribute(tag, '', 'ContentType') ?? '';
    const extension = xmlAttribute(tag, '', 'Extension');
    const name = xmlAttribute(tag, '', 'PartName');
    if (tag.local === 'Default' && extension !== undefined) defaults.set(extension.toLowerCase(), type);
    if (tag.local === 'Override' && name !== undefined) overrides.set(name.slice(1).toLowerCase(), type);
  }
  const declared = (name: string) =>
    overrides.get(name.toLowerCase()) ?? defaults.get(path.posix.extname(name).slice(1).toLowerCase());
  return [...names].filter((name) => declared(name) === contentType);
}

export interface PartLink {
  type: string;
  target: string;
}

export function relationships(xml: string | undefined, from: string): Map<string, PartLink> {
  const links = new Map<string, PartLink>();
  if (xml === undefined) return links;
  const root = readSmallXml(xml);
  if (root.tag.uri !== PACKAGE_REL || root.tag.local !== 'Relationships') {
    throw new Error(`Unknown relationships root in ${from}`);
  }
  for (const { tag } of root.children) {
    if (tag.uri !== PACKAGE_REL || tag.local !== 'Relationship') continue;
    if (xmlAttribute(tag, '', 'TargetMode') === 'External') continue;
    const id = xmlAttribute(tag, '', 'Id');
    const type = xmlAttribute(tag, '', 'Type')?.split('/').at(-1);
    const target = xmlAttribute(tag, '', 'Target');
    if (!id || !type || !target) throw new Error(`Incomplete relationship in ${from}`);
    links.set(id, { type, target: path.posix.resolve('/', path.posix.dirname(from), target).slice(1) });
  }
  return links;
}

/** Presentation order and comment ids come from the same slide list (#1781). */
export function slideOrdinals(parts: ReadonlyMap<string, Buffer>) {
  const xml = parts.get(PRESENTATION_PART)?.toString('utf8');
  if (xml === undefined) return undefined;
  const links = relationships(parts.get(relationshipsPart(PRESENTATION_PART))?.toString('utf8'), PRESENTATION_PART);
  const root = readSmallXml(xml);
  if (!inNamespace(root.tag.uri, PRESENTATION) || root.tag.local !== 'presentation') {
    throw new Error('Unknown presentation root');
  }
  const list = root.children.find(({ tag }) => inNamespace(tag.uri, PRESENTATION) && tag.local === 'sldIdLst');
  const paths = new Map<string, number>();
  const ids = new Map<string, number>();
  let ordinal = 0;
  for (const { tag } of list?.children ?? []) {
    if (!inNamespace(tag.uri, PRESENTATION) || tag.local !== 'sldId') continue;
    ordinal++;
    const rel = relationshipId(tag);
    const link = rel && links.get(rel);
    if (!link || link.type !== 'slide') throw new Error(`Missing presentation slide relationship: ${rel ?? ordinal}`);
    paths.set(link.target, ordinal);
    const id = xmlAttribute(tag, '', 'id');
    if (id) ids.set(id, ordinal);
  }
  return { paths, ids };
}

function relationshipId(tag: XmlTag): string | undefined {
  return xmlAttribute(tag, OFFICE_REL.transitional, 'id') ?? xmlAttribute(tag, OFFICE_REL.strict, 'id');
}

/** Names and targets of sheets as the workbook lists them (#426). */
export function workbookSheets(xml: string, links: ReadonlyMap<string, PartLink>) {
  const root = readSmallXml(xml);
  if (!namedXml(root, SPREADSHEET, 'workbook')) throw new Error('Unknown workbook root');
  const list = xmlChild(root, SPREADSHEET, 'sheets');
  return xmlChildren(list, SPREADSHEET, 'sheet').map(({ tag }) => {
    const link = links.get(relationshipId(tag) ?? '');
    return { name: xmlAttribute(tag, '', 'name') ?? '', target: link?.target };
  });
}
