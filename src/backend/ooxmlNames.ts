const office = 'http://schemas.openxmlformats.org';
const strict = 'http://purl.oclc.org/ooxml';

const names = (family: string, name: string) => ({
  transitional: `${office}/${family}/2006/${name}`,
  strict: `${strict}/${family}/${name}`,
});

export const WORD = names('wordprocessingml', 'main');
export const DRAWING = names('drawingml', 'main');
export const PRESENTATION = names('presentationml', 'main');
export const SPREADSHEET = names('spreadsheetml', 'main');
export const CHART = names('drawingml', 'chart');
export const DIAGRAM = names('drawingml', 'diagram');
export const OFFICE_REL = names('officeDocument', 'relationships');
export const PACKAGE_REL = `${office}/package/2006/relationships`;
export const PACKAGE_TYPES = `${office}/package/2006/content-types`;

export type Namespace = ReturnType<typeof names>;
export const inNamespace = (uri: string, namespace: Namespace | string): boolean =>
  typeof namespace === 'string' ? uri === namespace : uri === namespace.transitional || uri === namespace.strict;

export const MODERN_COMMENT = 'http://schemas.microsoft.com/office/powerpoint/2018/8/main';
export const SLIDE_MONIKER = 'http://schemas.microsoft.com/office/powerpoint/2013/main/command';
export const THREADED_COMMENT = 'http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments';
