// Colors for the exported deal memo. Retain its print lightness while applying the configured hue and chroma.
import { control, type Control } from '../control';

// sRGB and OKLCH conversion (https://bottosson.github.io/posts/oklab/).
type Rgb = [number, number, number];   // 0 to 1 each
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const fromLinear = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const hexRgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as Rgb;

/** a hex color's OKLCH: lightness 0 to 1, chroma (0 is gray), hue in degrees */
function oklch(hex: string): [number, number, number] {
  const [r, g, b] = hexRgb(hex).map(toLinear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [L, Math.hypot(A, B), ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360];
}

/** OKLCH to linear sRGB, which may fall outside 0 to 1 when the color cannot be shown */
function linearRgb(L: number, C: number, H: number): Rgb {
  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** OKLCH as a hex color; a chroma outside the sRGB gamut is lowered until it can, keeping the lightness and hue */
function hexOf(L: number, C: number, H: number): string {
  const fits = (c: number) => linearRgb(L, c, H).every((v) => v >= -1e-6 && v <= 1 + 1e-6);
  if (!fits(C)) {
    let low = 0;
    let high = C;
    for (let i = 0; i < 24; i++) {
      const middle = (low + high) / 2;
      if (fits(middle)) low = middle;
      else high = middle;
    }
    C = low;
  }
  return '#' + linearRgb(L, C, H)
    .map((v) => Math.round(fromLinear(Math.min(1, Math.max(0, v))) * 255).toString(16).padStart(2, '0')).join('');
}

export function memoColors(colors: Control['colors'] = control.colors) {
  const [, neutralChroma, neutralHue] = oklch(colors.neutral);
  const [, highChroma, highHue] = oklch(colors.red);
  const neutral = (lightness: number, strength = 0.7) => hexOf(lightness, neutralChroma * strength, neutralHue);
  return {
    ink: neutral(0.222),
    secondary: neutral(0.474),
    muted: neutral(0.484, 0.8),
    paper: neutral(0.994, 0.3),
    paperInk: neutral(0.226),
    high: hexOf(0.502, highChroma, highHue),
  };
}
