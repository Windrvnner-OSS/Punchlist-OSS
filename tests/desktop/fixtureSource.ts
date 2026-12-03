// Fixture anchors use LF even when Windows checks out the source with CRLF.
export function normalizeFixtureSource(source: string) {
  return source.replace(/\r\n/g, '\n');
}
