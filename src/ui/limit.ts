import { atLimit } from '../app/textLimit';
import { TOO_LONG } from '../domain/importExport';

/**
 * A text box whose text has reached the most one Excel cell holds shows a red outline, and the tooltip says why typing
 * has stopped there. The box itself stops further typing (`maxLength`, or the cited editor's own guard).
 */
export const limitClass = (text: string) => (atLimit(text) ? ' atlimit' : '');
/** the tooltip of a box at the limit */
export const limitTitle = (text: string) => (atLimit(text) ? TOO_LONG : undefined);
