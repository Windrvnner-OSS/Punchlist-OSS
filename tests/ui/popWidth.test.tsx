import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Existing selectors for popover content, bridge, visibility, and forced colors (design.md).
const allowedPopovers = new Set([
  '.ref .pop',
  '.ref .pop.up',
  '.ref .pop b',
  '.ref .pop i',
  '.ref .pop u',
  '.ref .pop i.psrc',
  '.ref .pop i.psrc>.docnm',
  '.ref .pop .pquote',
  '.ref .pop i.psrc .loc',
  '.ref .pop u.pfoot',
  '.ref .pop u.pfoot:hover',
  '.ref .pop::before',
  '.ref .pop.up::before',
  '.ref:hover .pop',
  '.ref:focus-within .pop',
  '.ref.nopop .pop',
  '.pop',
]);

// A selector list split on commas outside quotes, brackets, and parentheses.
const SELECTOR = /(?:[^,"'[\]()]|"[^"]*"|'[^']*'|\[[^\]]*\]|\([^)]*\))+/g;

// Every `selectors { body }` block, nested at-rules included, with the width values its body sets.
function popoverRules(css: string) {
  const rules: { selectors: string[]; widths: string[] }[] = [];
  for (const [, head, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (head.match(SELECTOR) ?? []).map((selector) => selector.trim())
      .filter((selector) => /\.pop(?![\w-])/.test(selector));
    const widths = [...body.matchAll(/(?:^|;)\s*width\s*:\s*([^;]+)/gi)].map((width) => width[1].trim());
    if (selectors.length) rules.push({ selectors, widths });
  }
  return rules;
}

function popoverWidths(css: string): string[] {
  return popoverRules(css).flatMap(({ selectors, widths }) =>
    selectors.flatMap((selector) => widths.map((width) => `${selector} ${width}`)));
}

function scopedPopovers(css: string): string[] {
  return popoverRules(css).flatMap(({ selectors }) => selectors.filter((selector) => !allowedPopovers.has(selector)));
}

// design.md: a source popover is 360px wide wherever it is shown.
describe('the source popover style', () => {
  const styles = ['src/styles.css', 'src/ui/ui.css'].map((file) => readFileSync(file, 'utf8'));

  it('is set by no rule but the one 360px rule', () => {
    expect(styles.flatMap(popoverWidths)).toEqual(['.ref .pop 360px']);
  });

  it('is styled by no rule scoped to a screen', () => {
    expect(styles.flatMap(scopedPopovers)).toEqual([]);
  });

  it('finds width overrides in grouped and nested rules', () => {
    const css = '@media print { .ref .pop.up, .ref .pop, .other { width: 240px; } }';
    expect(popoverWidths(css)).toEqual(['.ref .pop.up 240px', '.ref .pop 240px']);
  });

  it('finds a width override with an uppercase property name', () => {
    expect(popoverWidths('.ref .pop.up { WIDTH: 240px; }')).toEqual(['.ref .pop.up 240px']);
  });

  it.each([
    '#app .ref .pop',
    '[data-screen="a,b"] .ref .pop',
    '.chat > .ref .pop',
    '.ref .pop.extra',
  ])('finds the unexpected selector %s in a list', (selector) => {
    expect(scopedPopovers(`.ref .pop, ${selector}, .other { color: red; }`)).toEqual([selector]);
  });
});
