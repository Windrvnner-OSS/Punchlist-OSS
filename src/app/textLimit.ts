import { TEXT_MAX } from '../domain/importExport';

export const atLimit = (text: string): boolean => text.length >= TEXT_MAX;
