// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { serviceNameProblems, serviceNameMatchesIn } from './vendorNamesKit';

describe('the service name scan', () => {
  it('finds the default service name in a string or JSX text, and not in a comment', () => {
    const service = 'Intel' + 'ligence';
    const source = [
      `// ${service} is named in a comment only`,
      `export const empty = <p>${service} found nothing</p>;`,
      `export const title = 'Sign in to ${service}';`,
      `export const wait = \`Waiting for ${service}…\`;`,
      "export const plain = 'Intelligent design';",
      `export const tip = <button title="Ask ${service.toUpperCase()}" />;`,
    ].join('\n');
    expect(serviceNameMatchesIn('src/app/x.tsx', source).map((match) => match.number)).toEqual([2, 3, 4, 6]);
  });

  it.each(['OpenAI', 'Anthropic', 'Claude', 'ChatGPT', 'Azure', 'Bedrock', 'Vertex', 'North', 'gpt-5', 'Haiku'])(
    'does not report the provider or model name %s, which the CLI may print',
    (name) => {
      const source = `export const label = 'Ask ${name}'; export const text = \`${name} said no\`;`;
      for (const file of ['src/app/x.ts', 'src/cli/x.ts', 'src/host/x.ts']) {
        expect(serviceNameMatchesIn(file, source)).toEqual([]);
      }
    },
  );

  it('reports unlisted service names for all public source boundaries and skips connectors', () => {
    const service = 'Intel' + 'ligence';
    const sources: Record<string, string> = {
      'src/app/x.ts': `export const label = '${service} and ${service.toLowerCase()}';`,
      'src/cli/x.ts': `export const label = '${service.toUpperCase()}';`,
      'src/host/x.ts': `export const label = \`${service}\`;`,
      'src/host/clean.ts': `export const ${service} = 1; // ${service}`,
      'src/backend/x.ts': `export const label = '${service}';`,
    };
    const readSource = vi.fn((file: string) => sources[file]);
    const problems = serviceNameProblems(Object.keys(sources), readSource, [], { decisions: [], verified: [] });
    expect(problems).toEqual([
      expect.stringMatching(/^src\/app\/x\.ts .*: 2 not listed \(lines 1, 1\)$/),
      expect.stringMatching(/^src\/cli\/x\.ts .*: 1 not listed \(lines 1\)$/),
      expect.stringMatching(/^src\/host\/x\.ts .*: 1 not listed \(lines 1\)$/),
    ]);
    expect(readSource).not.toHaveBeenCalledWith('src/backend/x.ts');
  });

  it('records each occurrence at its own line, deep in a multi-line template too', () => {
    const service = 'Intel' + 'ligence';
    const lines = ['export const text = `', 'plain', `ask ${service} or ${service}`, `and ${service}`, '`;'];
    const source = lines.join('\n');
    const matches = serviceNameMatchesIn('src/app/x.ts', source);
    expect(matches.map((match) => [match.number, match.line])).toEqual([
      [3, `ask ${service} or ${service}`], [3, `ask ${service} or ${service}`], [4, `and ${service}`],
    ]);
  });

  it('fails on a source that does not parse, rather than reading none of it', () => {
    expect(() => serviceNameMatchesIn('src/app/x.ts', 'export const = ;')).toThrow(/x\.ts/);
  });
});
