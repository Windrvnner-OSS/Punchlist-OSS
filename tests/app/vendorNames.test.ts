// @vitest-environment node
// The scan for vendor names, which the allowance checks across src (tests/app/vendorModelNames.test.ts). The service
// name and the AI label come from the control file (names.service, names.aiContent), never written in
// (docs/review-prompt.md, Privacy).
import { describe, expect, it, vi } from 'vitest';
import { screenVendorProblems, vendorMatchesIn } from './vendorNamesKit';

describe('the vendor name scan', () => {
  it('finds a vendor or the default service name in a string or JSX text, and not in a comment', () => {
    const service = 'Intel' + 'ligence';
    const vendor = 'Cla' + 'ude';
    const source = [
      `// ${vendor} is named in a comment only`,
      `export const empty = <p>${vendor} found nothing</p>;`,
      `export const title = 'Sign in to ${service}';`,
      `export const wait = \`Waiting for ${service}…\`;`,
      "export const plain = 'Northwest office';",
      `export const tip = <button title="Ask ${vendor.toUpperCase()}" />;`,
    ].join('\n');
    expect(vendorMatchesIn('src/ui/x.tsx', source).map((match) => match.number)).toEqual([2, 3, 4, 6]);
  });

  it('reports unlisted vendor counts for all public source boundaries and skips connectors', () => {
    const sources: Record<string, string> = {
      'src/ui/x.tsx': 'export const label = <p>Claude and Claude</p>;',
      'src/app/x.ts': "export const label = 'hAiKu';",
      'src/cli/x.ts': "export const label = 'gPt';",
      'src/host/x.ts': 'export const label = `aZuRe`;',
      'src/host/clean.ts': 'export const Claude = 1; // Claude',
      'src/backend/x.ts': "export const label = 'Claude';",
    };
    const readSource = vi.fn((file: string) => sources[file]);
    const problems = screenVendorProblems(Object.keys(sources), readSource, [], { decisions: [], verified: [] });
    expect(problems).toEqual([
      expect.stringMatching(/^src\/app\/x\.ts .*: 1 not listed \(lines 1\)$/),
      expect.stringMatching(/^src\/cli\/x\.ts .*: 1 not listed \(lines 1\)$/),
      expect.stringMatching(/^src\/host\/x\.ts .*: 1 not listed \(lines 1\)$/),
      expect.stringMatching(/^src\/ui\/x\.tsx .*: 2 not listed \(lines 1, 1\)$/),
    ]);
    expect(readSource).not.toHaveBeenCalledWith('src/backend/x.ts');
  });

  it.each(['Codex', 'AWS', 'Amazon', 'Microsoft', 'Google'])('recognizes %s as a whole word', (vendor) => {
    const source = [
      `export const label = '${vendor.toLowerCase()}';`,
      `export const plain = '${vendor}ish';`,
    ].join('\n');
    expect(vendorMatchesIn('src/ui/x.ts', source).map((match) => match.number)).toEqual([1]);
  });

  it('records each occurrence at its own line, deep in a multi-line template too', () => {
    const vendor = 'Cla' + 'ude';
    const source = ['export const text = `', 'plain', `ask ${vendor} or ${vendor}`, `and ${vendor}`, '`;'].join('\n');
    const matches = vendorMatchesIn('src/app/x.ts', source);
    expect(matches.map((match) => [match.number, match.line])).toEqual([
      [3, `ask ${vendor} or ${vendor}`], [3, `ask ${vendor} or ${vendor}`], [4, `and ${vendor}`],
    ]);
  });

  it('fails on a source that does not parse, rather than reading none of it', () => {
    expect(() => vendorMatchesIn('src/app/x.ts', 'export const = ;')).toThrow(/x\.ts/);
  });
});
