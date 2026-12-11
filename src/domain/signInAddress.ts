/** A browser may show the callback address without its http:// prefix. */
export function parseSignInAddress(address: string): URL | null {
  const typed = address.trim();
  return URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`);
}

/** A provider can echo the whole callback address or its one-use credentials separately (#1739). */
export function signInAddressSecrets(address: string): string[] {
  const params = parseSignInAddress(address)?.searchParams;
  return [address, ...params?.getAll('code') ?? [], ...params?.getAll('state') ?? []];
}
