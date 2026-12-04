import type { SheetStyle } from '../ports/sheetRead';
import {
  attr, enabled, numberAttr, openingOf, readCellFormats, tags, unescapeXml, workbookPartText,
} from './xlsxParts';
import type { ZipPackage } from './zipParts';

export interface WorkbookStyles {
  styles: SheetStyle[];
  defaultFont?: { family?: string; size?: number };
  isDate(style: number): boolean;
}

type ColorOf = (tag: string) => string | undefined;
const firstTag = (xml: string, name: string) => tags(xml, name)[0] ?? '';
const value = (xml: string, name: string) => attr(firstTag(xml, name), 'val');

// SpreadsheetML color indices address this palette unless the file supplies its own.
const INDEXED_COLORS = (
  '000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF ' +
  '000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF ' +
  '800000 008000 000080 808000 800080 008080 C0C0C0 808080 ' +
  '9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF ' +
  '000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF ' +
  '00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 ' +
  '3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 ' +
  '003366 339966 003300 333300 993300 993366 333399 333333'
).split(' ');

/** Change lightness in HSL while preserving hue and saturation. */
function tintRgb(rgb: string, tint: number): string {
  const channels = [0, 2, 4].map((offset) => Number.parseInt(rgb.slice(offset, offset + 2), 16) / 255);
  const low = Math.min(...channels);
  const high = Math.max(...channels);
  const lightness = (low + high) / 2;
  const adjusted = tint < 0 ? lightness * (1 + tint) : lightness + (1 - lightness) * tint;
  const originalChroma = 1 - Math.abs(2 * lightness - 1);
  const newChroma = 1 - Math.abs(2 * adjusted - 1);
  return channels.map((channel) => {
    const shifted = originalChroma === 0 ? adjusted : adjusted + (channel - lightness) * newChroma / originalChroma;
    return Math.round(shifted * 255).toString(16).padStart(2, '0');
  }).join('');
}

function readThemeColors(xml: string): (string | undefined)[] {
  const scheme = firstTag(xml, 'clrScheme');
  // Theme references use this order regardless of the sequence of elements in clrScheme.
  const names = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6',
    'hlink', 'folHlink'];
  return names.map((name) => {
    const entry = firstTag(scheme, name);
    return value(entry, 'srgbClr') ?? attr(firstTag(entry, 'sysClr'), 'lastClr');
  });
}

function readColors(xml: string, themeXml: string): ColorOf {
  const indexed = tags(firstTag(xml, 'indexedColors'), 'rgbColor').map((tag) => attr(tag, 'rgb'));
  const theme = readThemeColors(themeXml);
  return (tag) => {
    const themeIndex = numberAttr(tag, 'theme');
    const colorIndex = numberAttr(tag, 'indexed');
    const rgb = attr(tag, 'rgb') ?? (themeIndex === undefined ? undefined : theme[themeIndex])
      ?? (colorIndex === undefined ? undefined : indexed[colorIndex] ?? INDEXED_COLORS[colorIndex]);
    if (!rgb || !/^(?:[\da-f]{2})?[\da-f]{6}$/i.test(rgb)) return undefined;
    const tint = numberAttr(tag, 'tint') ?? 0;
    const hex = rgb.slice(-6);
    return `#${(tint ? tintRgb(hex, tint) : hex).toUpperCase()}`;
  };
}

function fontFlag(xml: string, name: string) {
  const tag = firstTag(xml, name);
  return tag ? enabled(attr(tag, 'val') ?? '1') : undefined;
}

function readFont(xml: string, colorOf: ColorOf): SheetStyle['font'] {
  const name = value(xml, 'name');
  const size = numberAttr(firstTag(xml, 'sz'), 'val');
  const bold = fontFlag(xml, 'b');
  const italic = fontFlag(xml, 'i');
  const strike = fontFlag(xml, 'strike');
  const underlineTag = firstTag(xml, 'u');
  const color = colorOf(firstTag(xml, 'color'));
  return {
    ...(name !== undefined && { family: unescapeXml(name) }),
    ...(size !== undefined && { size }),
    ...(bold !== undefined && { bold }),
    ...(italic !== undefined && { italic }),
    ...(strike !== undefined && { strike }),
    ...(underlineTag && { underline: attr(underlineTag, 'val') ?? 'single' }),
    ...(color !== undefined && { color }),
  };
}

function readFill(xml: string, colorOf: ColorOf): SheetStyle['fill'] {
  const pattern = attr(firstTag(xml, 'patternFill'), 'patternType');
  const foreground = colorOf(firstTag(xml, 'fgColor'));
  if (!pattern || pattern === 'none' || !foreground) return;
  const background = colorOf(firstTag(xml, 'bgColor'));
  return { pattern, foreground, ...(background !== undefined && { background }) };
}

function readBorders(xml: string, colorOf: ColorOf): SheetStyle['borders'] {
  const borders: NonNullable<SheetStyle['borders']> = {};
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const tag = firstTag(xml, side);
    const style = attr(tag, 'style');
    if (!style || style === 'none') continue;
    const color = colorOf(firstTag(tag, 'color'));
    borders[side] = { style, ...(color !== undefined && { color }) };
  }
  return Object.keys(borders).length ? borders : undefined;
}

function readAlignment(tag: string): SheetStyle {
  const horizontal = attr(tag, 'horizontal');
  const vertical = attr(tag, 'vertical');
  const indent = numberAttr(tag, 'indent');
  const wrap = attr(tag, 'wrapText');
  return {
    ...(horizontal !== undefined && { horizontal }),
    ...(vertical !== undefined && { vertical }),
    ...(indent !== undefined && { indent }),
    ...(wrap !== undefined && { wrap: enabled(wrap) }),
  };
}

function inherits(tag: string, apply: string): boolean {
  const flag = attr(tag, apply);
  return flag !== undefined && !enabled(flag);
}

function formatIndex(own: string, base: string, id: string, apply: string): number {
  const inherited = numberAttr(base, id) ?? 0;
  return inherits(own, apply) ? inherited : numberAttr(own, id) ?? inherited;
}

function resolveFormat(xf: string, bases: string[]) {
  const own = openingOf(xf);
  const base = bases[numberAttr(own, 'xfId') ?? 0] ?? '';
  const baseOpen = base ? openingOf(base) : '';
  const ownAlignment = firstTag(xf, 'alignment');
  const baseAlignment = firstTag(base, 'alignment');
  return {
    font: formatIndex(own, baseOpen, 'fontId', 'applyFont'),
    fill: formatIndex(own, baseOpen, 'fillId', 'applyFill'),
    border: formatIndex(own, baseOpen, 'borderId', 'applyBorder'),
    number: formatIndex(own, baseOpen, 'numFmtId', 'applyNumberFormat'),
    alignment: readAlignment(!inherits(own, 'applyAlignment') && ownAlignment ? ownAlignment : baseAlignment),
  };
}

function dateFormat(id: number, customFormats: Map<number, string>): boolean {
  // Built-in date and time formats include the locale-specific date/time ranges.
  if ((id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58)) {
    return true;
  }
  const code = customFormats.get(id);
  if (code === undefined) return false;
  // Elapsed time tokens are meaningful, unlike the other bracketed directives.
  const tokens = code.replace(/"[^"]*"|[\\_*].|\[(?![hms]+\])[^\]]*\]|General/gi, '');
  return /[ymdhs]/i.test(tokens);
}

function workbookDefaultFont(xml: string, bases: string[], fonts: SheetStyle['font'][]): WorkbookStyles['defaultFont'] {
  const normal = tags(firstTag(xml, 'cellStyles'), 'cellStyle').find((tag) => attr(tag, 'builtinId') === '0') ?? '';
  const base = bases[numberAttr(normal, 'xfId') ?? 0];
  const font = fonts[numberAttr(base ? openingOf(base) : '', 'fontId') ?? 0];
  if (font?.family === undefined && font?.size === undefined) return undefined;
  return {
    ...(font.family !== undefined && { family: font.family }),
    ...(font.size !== undefined && { size: font.size }),
  };
}

export function readWorkbookStyles(zip: ZipPackage): WorkbookStyles {
  const xml = workbookPartText(zip, 'styles');
  const { customFormats, cellXfs } = readCellFormats(zip, xml);
  const colorOf = readColors(xml, workbookPartText(zip, 'theme'));
  const fonts = tags(firstTag(xml, 'fonts'), 'font').map((tag) => readFont(tag, colorOf));
  const fills = tags(firstTag(xml, 'fills'), 'fill').map((tag) => readFill(tag, colorOf));
  const borders = tags(firstTag(xml, 'borders'), 'border').map((tag) => readBorders(tag, colorOf));
  const bases = tags(firstTag(xml, 'cellStyleXfs'), 'xf');
  const formats = (cellXfs.length ? cellXfs : ['<xf/>']).map((xf) => resolveFormat(xf, bases));
  const styles = formats.map((format) => {
    const font = fonts[format.font];
    const fill = fills[format.fill];
    const sides = borders[format.border];
    return { ...format.alignment, ...(font && { font }), ...(fill && { fill }), ...(sides && { borders: sides }) };
  });
  const dates = formats.map((format) => dateFormat(format.number, customFormats));
  return { styles, defaultFont: workbookDefaultFont(xml, bases, fonts), isDate: (style) => dates[style] ?? false };
}
