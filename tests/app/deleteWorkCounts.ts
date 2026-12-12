import { Combined } from '../../src/backend/changeLog';
import { LogRepository } from '../../src/backend/logRepository';
import { Mem } from './pcs';

/** Count logical records and journal accesses, not elapsed time on the runner. */
export async function deleteWorkCounts(work: () => Promise<void>) {
  const counts = { questions: 0, transactions: 0, syncs: 0, reads: 0, writes: 0 };
  const state = Combined.prototype.state;
  const transaction = LogRepository.prototype.transaction;
  const sync = LogRepository.prototype.sync;
  const journalRead = Mem.prototype.readJournalBytes;
  let readingJournal = false;
  const read = Mem.prototype.read;
  const append = Mem.prototype.append;
  const write = Mem.prototype.write;
  Combined.prototype.state = function (...args) {
    if (args[0] === 'question') counts.questions++;
    return state.apply(this, args);
  };
  LogRepository.prototype.transaction = function (change) {
    counts.transactions++;
    return transaction.call(this, change);
  };
  LogRepository.prototype.sync = function () {
    counts.syncs++;
    return sync.call(this);
  };
  Mem.prototype.readJournalBytes = function (...args) {
    readingJournal = true;
    try {
      const result = journalRead.apply(this, args);
      // On disk an unchanged cursor does not read journal bytes.
      if (result.kind === 'whole' || result.kind === 'suffix') counts.reads++;
      return result;
    } finally {
      readingJournal = false;
    }
  };
  Mem.prototype.read = function (name) {
    if (!readingJournal) counts.reads++;
    return read.call(this, name);
  };
  Mem.prototype.append = function (name, text) {
    counts.writes++;
    append.call(this, name, text);
  };
  Mem.prototype.write = function (name, text) {
    counts.writes++;
    write.call(this, name, text);
  };
  try {
    await work();
    return counts;
  } finally {
    Combined.prototype.state = state;
    LogRepository.prototype.transaction = transaction;
    LogRepository.prototype.sync = sync;
    Mem.prototype.readJournalBytes = journalRead;
    Mem.prototype.read = read;
    Mem.prototype.append = append;
    Mem.prototype.write = write;
  }
}
