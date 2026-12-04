import type { QaLog, Question } from '../domain/model';

export const qaLogVersion = (last: QaLog['last']) => last?.version;

export function matchesQaLogPick(last: QaLog['last'], { logPick }: Pick<Question, 'logPick'>) {
  return !!logPick && logPick.of === last?.version;
}
