/**
 * LaTeX-style notation in a text, which the model is told not to write (plain symbols such as
 * + − × ÷ * / = % are fine): the pieces found, none when there are none. A $ before a figure is money, not notation:
 * only $ around a formula counts.
 */
export function notation(text: string): string[] {
  const found = [
    /\$\$[\s\S]+?\$\$/g,                                    // $$ … $$
    /\$[^$\n]*[\\^_{}][^$\n]*\$/g,                          // $ … $ around something with markup in it
    /\\[a-zA-Z]+(?:\{[^}]*\})*/g,                           // \frac{a}{b}, \times, \text{…}
    /\\[()[\]]/g,                                           // \( \) \[ \]
    /[A-Za-z0-9)\]}]+\s*[\^_]\s*\{[^}]*\}/g,                // x^{2}, DSCR_{min}
  ].flatMap((re) => text.match(re) ?? []);
  return [...new Set(found)];
}
