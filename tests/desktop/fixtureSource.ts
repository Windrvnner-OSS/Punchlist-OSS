import assert from 'node:assert/strict';

// Fixture anchors use LF even when Windows checks out the source with CRLF.
export function normalizeFixtureSource(source: string) {
  return source.replace(/\r\n/g, '\n');
}

export function replaceFixtureSource(source: string, anchor: string, replacement: string): string {
  const normalized = normalizeFixtureSource(source);
  assert.equal(normalized.split(anchor).length, 2, `Expected one fixture anchor: ${anchor}`);
  return normalized.replace(anchor, () => replacement);
}
