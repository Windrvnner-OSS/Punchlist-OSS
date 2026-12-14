import { count, flag } from './controlEntries';

export const modelCallDebug = {
  callLog: flag(
    true,
    'Keep a local debugging log of model calls, including rejected replies. Read it with the calls command.',
  ),
  callLogBytes: count(
    20_000_000,
    'The byte cap for the numbered model call log. Rotation removes the oldest entries.',
    1_000,
  ),
};

export const modelAtOnce = count(
  4,
  'Separate caps on model calls and jobs in flight. The app halves both when the service '
    + 'is busy and raises them by one after enough clean runs.',
  1,
);
