/** Keep a scalar on one physical line without losing its original characters. */
export function escapeLine(value: string): string {
  return value.replace(/[\\\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, (char) => {
    if (char === '\\') return '\\\\';
    if (char === '\n') return '\\n';
    if (char === '\r') return '\\r';
    if (char === '\t') return '\\t';
    return '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0');
  });
}
