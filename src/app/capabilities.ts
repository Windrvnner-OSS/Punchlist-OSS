import type { Services } from '../ports';

type OptionalServices = Pick<Services, 'ai' | 'qaLogs' | 'signin' | 'place'>;

export interface Capabilities {
  readonly checklist: boolean;
  readonly phrase: boolean;
  readonly checkAll: boolean;
  readonly memo: boolean;
  readonly issuesList: boolean;
  readonly addresses: boolean;
  readonly merge: boolean;
  readonly layout: boolean;
  readonly research: boolean;
  readonly stop: boolean;
  readonly reword: boolean;
  readonly sameMeaning: boolean;
  readonly qaLogs: boolean;
  readonly signin: boolean;
  readonly place: boolean;
}

/** Take a snapshot of the available ports and model methods. */
export function capabilities(services?: OptionalServices): Capabilities {
  return {
    checklist: !!services?.ai.checklist,
    phrase: !!services?.ai.phrase,
    checkAll: !!services?.ai.checkAll,
    memo: !!services?.ai.memo,
    issuesList: !!services?.ai.issuesList,
    addresses: !!services?.ai.addresses,
    merge: !!services?.ai.merge,
    layout: !!services?.ai.layout,
    research: !!services?.ai.research,
    stop: !!services?.ai.stop,
    reword: !!services?.ai.reword,
    sameMeaning: !!services?.ai.sameMeaning,
    qaLogs: !!services?.qaLogs,
    signin: !!services?.signin,
    place: !!services?.place,
  };
}
