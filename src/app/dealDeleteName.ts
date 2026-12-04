/** Delete confirmation requires the deal name exactly as stored. */
export function typedDeleteNameMatches(typed: string, name: string): boolean {
  return typed === name;
}
