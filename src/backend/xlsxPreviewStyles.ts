import { DRAWING, SPREADSHEET } from './ooxmlNames';
import { readSmallXml, xmlChild, xmlChildren, type XmlNode } from './xmlStream';
import type { SheetStyle } from '../ports/sheetRead';
import {
  nodeAttribute as attr, enabled, numberAttr, readCellFormats, workbookPartText, workbookStylesXml,
} from './xlsxParts';
import type { ZipPackage } from './zipParts';

export interface WorkbookStyles {
  styles: SheetStyle[];
  defaultFont?: { family?: string; size?: number };
  isDate(style: number): boolean;
}

type ColorOf = (tag: XmlNode | undefined) => string | undefined;
const firstTag = (node: XmlNode | undefined, name: string) => xmlChild(node, SPREADSHEET, name);
const value = (xml: XmlNode | undefined, name: string) => attr(firstTag(xml, name), 'val');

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
  const root = xml ? readSmallXml(xml) : undefined;
  const scheme = xmlChild(xmlChild(root, DRAWING, 'themeElements'), DRAWING, 'clrScheme');
  // Theme references use this order regardless of the sequence of elements in clrScheme.
  const names = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6',
    'hlink', 'folHlink'];
  return names.map((name) => {
    const entry = xmlChild(scheme, DRAWING, name);
    return attr(xmlChild(entry, DRAWING, 'srgbClr'), 'val') ?? attr(xmlChild(entry, DRAWING, 'sysClr'), 'lastClr');
  });
}

function readColors(xml: XmlNode | undefined, themeXml: string): ColorOf {
  const indexedColors = firstTag(firstTag(xml, 'colors'), 'indexedColors');
  const indexed = xmlChildren(indexedColors, SPREADSHEET, 'rgbColor').map((tag) => attr(tag, 'rgb'));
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

function fontFlag(xml: XmlNode | undefined, name: string) {
  const tag = firstTag(xml, name);
  return tag ? enabled(attr(tag, 'val') ?? '1') : undefined;
}

function readFont(xml: XmlNode | undefined, colorOf: ColorOf): SheetStyle['font'] {
  const name = value(xml, 'name');
  const size = numberAttr(firstTag(xml, 'sz'), 'val');
  const bold = fontFlag(xml, 'b');
  const italic = fontFlag(xml, 'i');
  const strike = fontFlag(xml, 'strike');
  const underlineTag = firstTag(xml, 'u');
  const color = colorOf(firstTag(xml, 'color'));
  return {
    ...(name !== undefined && { family: name }),
    ...(size !== undefined && { size }),
    ...(bold !== undefined && { bold }),
    ...(italic !== undefined && { italic }),
    ...(strike !== undefined && { strike }),
    ...(underlineTag && { underline: attr(underlineTag, 'val') ?? 'single' }),
    ...(color !== undefined && { color }),
  };
}

function readFill(xml: XmlNode | undefined, colorOf: ColorOf): SheetStyle['fill'] {
  const pattern = attr(firstTag(xml, 'patternFill'), 'patternType');
  const foreground = colorOf(firstTag(firstTag(xml, 'patternFill'), 'fgColor'));
  if (!pattern || pattern === 'none' || !foreground) return;
  const background = colorOf(firstTag(firstTag(xml, 'patternFill'), 'bgColor'));
  return { pattern, foreground, ...(background !== undefined && { background }) };
}

function readBorders(xml: XmlNode | undefined, colorOf: ColorOf): SheetStyle['borders'] {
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

function readAlignment(tag: XmlNode | undefined): SheetStyle {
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

function inherits(tag: XmlNode | undefined, apply: string): boolean {
  const flag = attr(tag, apply);
  return flag !== undefined && !enabled(flag);
}

function formatIndex(own: XmlNode | undefined, base: XmlNode | undefined, id: string, apply: string): number {
  const inherited = numberAttr(base, id) ?? 0;
  return inherits(own, apply) ? inherited : numberAttr(own, id) ?? inherited;
}

function resolveFormat(own: XmlNode | undefined, bases: XmlNode[]) {
  const base = bases[numberAttr(own, 'xfId') ?? 0];
  const ownAlignment = firstTag(own, 'alignment');
  const baseAlignment = firstTag(base, 'alignment');
  return {
    font: formatIndex(own, base, 'fontId', 'applyFont'),
    fill: formatIndex(own, base, 'fillId', 'applyFill'),
    border: formatIndex(own, base, 'borderId', 'applyBorder'),
    number: formatIndex(own, base, 'numFmtId', 'applyNumberFormat'),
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

function workbookDefaultFont(
  xml: XmlNode | undefined, bases: XmlNode[], fonts: SheetStyle['font'][],
): WorkbookStyles['defaultFont'] {
  const styles = xmlChildren(firstTag(xml, 'cellStyles'), SPREADSHEET, 'cellStyle');
  const normal = styles.find((tag) => attr(tag, 'builtinId') === '0');
  const base = bases[numberAttr(normal, 'xfId') ?? 0];
  const font = fonts[numberAttr(base, 'fontId') ?? 0];
  if (font?.family === undefined && font?.size === undefined) return undefined;
  return {
    ...(font.family !== undefined && { family: font.family }),
    ...(font.size !== undefined && { size: font.size }),
  };
}

export function readWorkbookStyles(zip: ZipPackage): WorkbookStyles {
  const xml = workbookStylesXml(zip);
  const { customFormats, cellXfs } = readCellFormats(zip, xml);
  const colorOf = readColors(xml, workbookPartText(zip, 'theme'));
  const fonts = xmlChildren(firstTag(xml, 'fonts'), SPREADSHEET, 'font').map((tag) => readFont(tag, colorOf));
  const fills = xmlChildren(firstTag(xml, 'fills'), SPREADSHEET, 'fill').map((tag) => readFill(tag, colorOf));
  const borders = xmlChildren(firstTag(xml, 'borders'), SPREADSHEET, 'border').map((tag) => readBorders(tag, colorOf));
  const bases = xmlChildren(firstTag(xml, 'cellStyleXfs'), SPREADSHEET, 'xf');
  const formats = (cellXfs.length ? cellXfs : [undefined]).map((xf) => resolveFormat(xf, bases));
  const styles = formats.map((format) => {
    const font = fonts[format.font];
    const fill = fills[format.fill];
    const sides = borders[format.border];
    return { ...format.alignment, ...(font && { font }), ...(fill && { fill }), ...(sides && { borders: sides }) };
  });
  const dates = formats.map((format) => dateFormat(format.number, customFormats));
  return { styles, defaultFont: workbookDefaultFont(xml, bases, fonts), isDate: (style) => dates[style] ?? false };
}
