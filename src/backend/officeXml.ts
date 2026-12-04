import path from 'node:path';

export const XML_PREFIX = String.raw`(?:[\w.-]+:)?`;
export const RELATIONSHIP = new RegExp(`<${XML_PREFIX}Relationship\\s[^>]*>`, 'g');

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function xmlText(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (match, entity: string) => {
    if (entity.startsWith('#')) {
      const point = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return String.fromCodePoint(point);
    }
    return ENTITIES[entity] ?? match;
  });
}

export function attribute(tag: string, name: string): string {
  const value = new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`, 's').exec(tag)?.[2];
  return value === undefined ? '' : xmlText(value);
}

export function relatedPart(relationship: string, from: string): string | undefined {
  const target = attribute(relationship, 'Target');
  return target ? path.posix.resolve(from, target).slice(1) : undefined;
}

// Attribute values can contain ">" without ending the tag.
const ATTRIBUTES = String.raw`(?:[^<>"']|"[^"]*"|'[^']*')*`;

export function* elements(xml: string, name: string): Generator<[string, string, string]> {
  const open = `<${XML_PREFIX}${name}(?=[\\s/>])${ATTRIBUTES}>`;
  const close = `</${XML_PREFIX}${name}\\s*>`;
  const pattern = new RegExp(`(${open})(?:(?<=/>)|([\\s\\S]*?)${close})`, 'g');
  for (const [match, tag, body] of xml.matchAll(pattern)) yield [match, tag, body ?? ''];
}

export function openingTags(xml: string, name: string) {
  return xml.matchAll(new RegExp(`<${XML_PREFIX}${name}(?=[\\s/>])${ATTRIBUTES}>`, 'g'));
}

export function completeElements(xml: string, name: string): [string, string, string][] {
  const found = [...elements(xml, name)];
  if (found.length !== [...openingTags(xml, name)].length) throw new Error('A comment part is truncated');
  return found;
}
