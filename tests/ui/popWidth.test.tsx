import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// design.md: a source popover is 360px wide wherever it is shown,
// so no older rule narrows it on one screen.
describe('the source popover style', () => {
  const rules = ['src/styles.css', 'src/ui/ui.css'].flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/([^{}]*\.ref \.pop)\s*\{([^}]*)\}/g)]
      .map((m) => ({ selector: m[1].trim(), body: m[2] })));
  it('is set by no rule but the one 360px rule', () => {
    const widths = rules.flatMap((r) => [...r.body.matchAll(/(?:^|;)\s*width:\s*([^;]+)/g)]
      .map((m) => `${r.selector} ${m[1]}`));
    expect(widths).toEqual([expect.stringMatching(/^\.ref \.pop 360px$/)]);
  });
  // design.md: one popover look. A rule scoped to a screen (`.chat .ref .pop`) would give that screen its own.
  it('is styled by no rule scoped to a screen', () => {
    const scoped = ['src/styles.css', 'src/ui/ui.css'].flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/[.\w-]+\s+\.ref(?::[\w-]+)?\s+\.pop\b/g)].map((m) => m[0]));
    expect(scoped).toEqual([]);
  });
});
