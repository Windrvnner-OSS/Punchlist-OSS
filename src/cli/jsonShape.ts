import { typeOfProperty, type Property } from './input';

/** Structured values have a JSON form. Lists can also take repeated flags. */
export function takesJson(schema: Property): boolean {
  const type = typeOfProperty(schema);
  return type === 'object' || type === 'array' || (schema.anyOf ?? []).some(takesJson);
}

/** Print schema notation, marking optional keys with ?, without inventing sample field values. */
export function jsonShape(schema: Property): string {
  if (schema.anyOf) return schema.anyOf.map(jsonShape).join(' | ');
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(' | ');
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.type === 'array') return `[${jsonShape(schema.items ?? {})}]`;
  if (schema.type === 'object') {
    const fields = Object.entries(schema.properties ?? {}).map(([key, value]) => {
      const suffix = schema.required?.includes(key) ? '' : '?';
      return `${JSON.stringify(key)}${suffix}: ${jsonShape(value)}`;
    });
    const additional = schema.additionalProperties;
    if (additional) fields.push(`"<key>": ${additional === true ? 'value' : jsonShape(additional)}`);
    return `{${fields.join(', ')}}`;
  }
  return schema.type === 'string' ? '"string"' : schema.type ?? 'value';
}
