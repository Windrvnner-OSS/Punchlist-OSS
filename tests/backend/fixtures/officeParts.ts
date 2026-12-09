import { DRAWING, PRESENTATION, WORD } from '../../../src/backend/ooxmlNames';

export const wordPart = (text: string, root = 'document') =>
  `<w:${root} xmlns:w="${WORD.transitional}">${text}</w:${root}>`;

export const slidePart = (text: string, attrs = '') =>
  `<p:sld xmlns:p="${PRESENTATION.transitional}" xmlns:a="${DRAWING.transitional}"${attrs}>${text}</p:sld>`;

export const relsPart = (text: string, prefix = '') =>
  `<${prefix}Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"
     xmlns:pkg="http://schemas.openxmlformats.org/package/2006/relationships">${text}</${prefix}Relationships>`;

export const deckPart = (text: string, root: string) =>
  `<${root} xmlns:p="${PRESENTATION.transitional}" xmlns:pres="${PRESENTATION.transitional}"
    xmlns:a="${DRAWING.transitional}" xmlns:draw="${DRAWING.transitional}"
    xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    xmlns:link="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"
    xmlns:p188="http://schemas.microsoft.com/office/powerpoint/2018/8/main"
    xmlns:pc="http://schemas.microsoft.com/office/powerpoint/2013/main/command">${text}</${root}>`;
