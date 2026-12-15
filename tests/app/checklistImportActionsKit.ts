// @vitest-environment node
import { vi } from 'vitest';
import { CreateDeal } from '../../src/app/commands/deals';
import { listId } from '../../src/domain/checklist';
import type { LineRead } from '../../src/domain/listRead';
import { ok } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { recoveryApp } from './recoveryKit';

export const ITEMS = 2000;
export const REPEATS = 20;
export const DEALS = ['Proseware', 'Wingtip', 'Fabrikam'];
export const HEADING = 'Project diligence';
export const NOTE = 'Cover note for counsel';
export const UNPLACED = 'A line the model never names';
/** The pasted list's own requests, in the portfolio's wording. */
export const REQUESTS = portfolioQuestions().slice(0, ITEMS - REPEATS);
export const REWORDS = [{ at: 1, text: `Please confirm: ${REQUESTS[1]}` }];

/** 2,000 items, the last 20 worded as the first 20, under a heading, then a note and a line the model never names. */
export function pastedList() {
  const fresh = Array.from(
    { length: ITEMS - REPEATS }, (_, index) => REQUESTS[index]);
  const lines = [HEADING, ...fresh, ...fresh.slice(0, REPEATS), NOTE, UNPLACED];
  return { text: lines.join('\n'), lines };
}

/** The model's reading: the heading, every item, the note left out, and the last line never named. */
export function modelReading(lines: string[]): LineRead[] {
  return lines.flatMap((line, index): LineRead[] => {
    const n = index + 1;
    if (line === HEADING) return [{ n, k: 'section' }];
    if (line === NOTE) return [{ n, k: 'left' }];
    if (line === UNPLACED) return [];
    return [{ n, k: 'item' }];
  });
}

/** A firm of three open deals whose model service reads, rewords and compares as the stand-ins say. */
export type StandIns = Pick<AiService, 'readList' | 'sameMeaning'>;
export async function firmApp(overrides: Partial<StandIns> = {}) {
  const app = recoveryApp();
  const { store } = app;
  await store.boot();
  for (const name of DEALS) await store.dispatch(CreateDeal, { name, folders: [] });
  const { text, lines } = pastedList();
  const readList = vi.fn<NonNullable<AiService['readList']>>(
    overrides.readList ?? (async () => ok({ lines: modelReading(lines) })));
  store.services.ai.readList = readList;
  store.services.ai.reword = async () => ok(REWORDS);
  store.services.ai.sameMeaning = overrides.sameMeaning ?? (async () => ok({ pairs: [] }));
  return { ...app, text, readList };
}

export const generalItems = (store: ReturnType<typeof recoveryApp>['store']) =>
  store.get().firmList[listId('broad', '')]?.items ?? [];
export const dealItems = (store: ReturnType<typeof recoveryApp>['store']) =>
  Object.values(store.get().items).filter((item) => !item.off);
