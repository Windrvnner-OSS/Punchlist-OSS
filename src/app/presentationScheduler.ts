import { realTime } from './storeTime';

export const presentationScheduler = {
  after(ms: number, effect: () => void): () => void {
    return realTime.after(ms, effect);
  },
  repeat(ms: number, effect: () => void): () => void {
    return realTime.repeat(ms, effect);
  },
};
