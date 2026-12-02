import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// design.md: a source popover is 360px wide wherever it is shown,
// so no older rule narrows it on one screen.
describe('the source popover width', () => {
  const rules = ['src/styles.css', 'src/ui/ui.css'].flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/([^{}]*\.ref \.pop)\s*\{([^}]*)\}/g)]
      .map((m) => ({ selector: m[1].trim(), body: m[2] })));
  it('is set by no rule but the one 360px rule', () => {
    const widths = rules.flatMap((r) => [...r.body.matchAll(/(?:^|;)\s*width:\s*([^;]+)/g)]
      .map((m) => `${r.selector} ${m[1]}`));
    expect(widths).toEqual([expect.stringMatching(/^\.ref \.pop 360px$/)]);
  });
});
