/** Keep display text on one line without changing the source value. */
export function singleLineDisplayText(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ');
}
