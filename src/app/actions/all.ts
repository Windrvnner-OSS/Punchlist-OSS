/** Every action in the catalog. */
import { Ask } from './ask';
import { CheckAnswer } from './checkAnswer';
import { CheckEverything } from './checkEverything';
import { ChecklistStanding } from './checklistStanding';
import { DealBrief } from './dealBrief';
import { MakeDealMemo } from './dealMemo';
import { OpenGaps } from './openGaps';

export const ACTIONS = [CheckEverything, MakeDealMemo, DealBrief, OpenGaps, ChecklistStanding, Ask, CheckAnswer];
