import type { Question } from '../domain/model';
import { hasTexts } from './keptText';

export type FieldDraft = { text: string; base: string; rev: number };

export const isFieldDraft = (value: unknown): value is FieldDraft =>
  hasTexts('text', 'base')(value) && Number.isInteger((value as Partial<FieldDraft>).rev);

export const differsFromResponse = (question: Question, text: string | undefined): boolean =>
  text !== undefined && text !== question.response && !!text.trim();
