/**
 * The control file: every value an end user may change, in one place, like the inputs tab of a model.
 *
 * Each value sits beside a one-line note and the range it may take. The app checks every value when it starts
 * (`assertControl`, called by the host and `composeBackend`), so a
 * typo stops the app with a message naming the value instead of running on it. Changing a value means rebuilding.
 *
 * Any layer may read this file. Code reads the plain values from `control`, never the notes.
 */
import { expected } from './domain/errors';
import { namesMatch } from './domain/names';
import { errorText } from './domain/result';
import type { MeaningModel } from './domain/meaningSearch';

/** One value: what it is now, a one-line note for whoever edits it, and what is wrong with a value outside its range
 * (null when fine). */
interface Entry<T> { value: T; note: string; problem(v: T): string | null }   // a method, so any Entry<T> counts as an Entry<unknown>

// ---- the kinds of value, each with its allowed range ---------------------------------------------------------------

/** a whole number from `min` up; `max` only where the thing measured has a real top (a percentage, a file name) */
const count = (value: number, note: string, min: number, max?: number): Entry<number> => ({
  value,
  note,
  problem: (v) => Number.isInteger(v) && v >= min && (max === undefined || v <= max) ? null : countProblem(min, max),
});
/** what is wrong with a whole number outside its range, naming the range */
const countProblem = (min: number, max?: number) => {
  const least = min.toLocaleString('en-US');
  const most = max === undefined ? '' : ` to ${max.toLocaleString('en-US')}`;
  return `must be a whole number from ${least}${most}`;
};
const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** how a span of time is said in a message: "15 minutes", "5 seconds" */
const span = (ms: number) => ms % DAY === 0 ? `${ms / DAY} days` : ms % HOUR === 0 ? `${ms / HOUR} h` : ms % MINUTE === 0 ? `${ms / MINUTE} min` : `${ms / SECOND} s`;
/** the longest delay a Node timer holds, in milliseconds (about 24.8 days); a longer one fires at once */
export const TIMER_MAX = 2 ** 31 - 1;
/** the latest date a JavaScript Date holds, as a span in milliseconds; a longer one cannot be turned into a date */
const DATE_MAX = 8.64e15;
/** a span of time in milliseconds, from `min` up to what a timer holds, or to `max` where no timer is involved */
const time = (value: number, note: string, min: number, max = TIMER_MAX): Entry<number> => ({
  value,
  note,
  problem: (v) => Number.isInteger(v) && v >= min && v <= max ? null : timeProblem(min, max),
});
/** what is wrong with a span of time outside its range, naming the range */
const timeProblem = (min: number, max: number) =>
  `must be a time in milliseconds from ${span(min)} to ${max.toLocaleString('en-US')} ms`;
/** One timer delay for each retry, in milliseconds. An empty schedule makes no retries. */
function retryWaits(value: readonly number[], note: string): Entry<readonly number[]> {
  const delay = time(1, '', 1);
  return {
    value,
    note,
    problem: (waits) => Array.isArray(waits) && [...waits].every((wait) => delay.problem(wait) === null)
      ? null : `must list whole millisecond delays from 1 to ${TIMER_MAX.toLocaleString('en-US')}`,
  };
}

/** text of `min` to `max` characters, with no spaces at either end */
const text = (value: string, note: string, min: number, max: number, also?: (v: string) => string | null): Entry<string> => ({
  value, note, problem: (v) => typeof v !== 'string' || v.length < min || v.length > max ? `must be text of ${min} to ${max} characters` : v.trim() !== v ? 'must not start or end with a space' : also?.(v) ?? null,
});
/** one of a few choices */
const choice = <T extends string>(value: T, note: string, allowed: readonly T[]): Entry<T> => ({
  value, note, problem: (v) => allowed.includes(v) ? null : `must be one of ${allowed.map((a) => `'${a}'`).join(', ')}`,
});
/** on or off */
const flag = (value: boolean, note: string): Entry<boolean> => ({ value, note, problem: (v) => typeof v === 'boolean' ? null : 'must be true or false' });
/** A name shown in output. An unusable value falls back to the default (see `shownName`). */
const label = (value: string, note: string): Entry<string> => ({ value, note, problem: () => null });
function matchingEntries(names: string[]): string | null {
  for (const [index, name] of names.entries()) {
    const earlier = names.slice(0, index).find((candidate) => namesMatch(candidate, name));
    if (earlier !== undefined) return `lists '${earlier}' and '${name}', which read as one`;
  }
  return null;
}

/** a list of words or phrases, each written once; `also` checks each entry further (null when fine) */
const words = (value: string[], note: string, min: number, max: number, also?: (w: string) => string | null): Entry<string[]> => ({
  value, note, problem: (v) => {
    if (!Array.isArray(v) || v.length < min || v.length > max) return `must list ${min} to ${max} entries`;
    const bad = v.find((w) => typeof w !== 'string' || !w.trim() || w.trim() !== w); if (bad !== undefined) return typeof bad === 'string' ? `has an empty entry or one with spaces at an end: '${bad}'` : `has an entry that is not text: ${String(bad)}`;
    const seen = new Set<string>(); for (const w of v) { const k = w.toLowerCase(); if (seen.has(k)) return `lists '${w}' twice`; seen.add(k); }
    for (const w of v) { const p = also?.(w); if (p) return p; }
    // a pick list also refuses two that read as one ("Légal" and "Legal"), which would show side by side
    return also ? matchingEntries(v) : null;
  },
});
/**
 * single words too ordinary to stand for a thing in the synonyms library (they may sit inside a phrase). 'licence' here
 * and in instrumentWords is the UK spelling on purpose: other parties' documents use it, and they must still match.
 */
const ORDINARY = ['consent', 'letter', 'policy', 'model', 'case', 'rights', 'security', 'charge', 'approval', 'memorandum', 'account', 'sheet', 'agreement', 'contract', 'report', 'lease', 'permit', 'license', 'licence', 'certificate', 'opinion', 'insurance', 'notice', 'schedule'];
/**
 * The search library applies unless search.builtInSynonyms is switched off (#1587).
 * It omits ambiguous project finance abbreviations. A deal's own paths can still spell them out.
 */
const AMBIGUOUS = ['TSA', 'DA', 'CTA', 'APA', 'BOP', 'MRA', 'LMA', 'REC', 'ITC', 'IE', 'LC', 'CP', 'FA', 'EP', 'HoT'];
/** groups of names for one thing (the synonyms library): each name in one group at most, no ordinary single word, no abbreviation known to mean two things */
const groups = (value: string[][], note: string, ordinary: readonly string[], ambiguous: readonly string[]): Entry<string[][]> => ({
  value, note, problem: (v) => {
    if (!Array.isArray(v)) return 'must list groups of names';
    const seen = new Map<string, number>(); const plain = new Set(ordinary.map((w) => w.toLowerCase())); const twoWays = new Set(ambiguous);
    for (const [i, g] of v.entries()) {
      if (!Array.isArray(g) || g.length < 2) return `group ${i + 1} must list two names or more`;
      for (const w of g) {
        if (typeof w !== 'string' || !w.trim() || w.trim() !== w) return `group ${i + 1} has an empty name or one with spaces at an end`;
        const k = w.toLowerCase(); if (seen.has(k)) return `'${w}' is in group ${seen.get(k)! + 1} and group ${i + 1}: a name may be in one group only`; seen.set(k, i);
        if (!/\s/.test(w) && plain.has(k)) return `'${w}' is an ordinary word: a group may hold it only within a phrase`;
        if (twoWays.has(w)) return `'${w}' means more than one thing in project finance and is left out`;
      }
    }
    return null;
  },
});
/** a name a person picks from a list: short enough for a pick list, on one line, and not the list's own "No …" option */
const pickName = (none: string) => (name: string) => {
  if (name.length > 40) return `has '${name}', longer than 40 characters`;
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff<>]/.test(name)) {
    return `has '${name}', with a line break, an unseen or control character, or an angle bracket`;
  }
  return namesMatch(name, none) ? `must not list '${name}': the app shows it for a record with none` : null;
};
/** a base color, #rrggbb */
const color = (value: string, note: string): Entry<string> => ({ value, note, problem: (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? null : 'must be a hex color like #2e4a63' });
/** a folder name Windows accepts */
const folderName = (v: string) => /[\\/:*?"<>|]/.test(v) || v === '.' || v === '..' ? 'must be a folder name: none of \\ / : * ? " < > |, and not . or ..' : null;

export type CloudProvider = 'gateway' | 'azure' | 'bedrock' | 'vertex' | 'chatgpt';
export type ModelProvider = 'claude' | 'north' | 'openai' | CloudProvider;

const cloudProviders: readonly CloudProvider[] = ['gateway', 'azure', 'bedrock', 'vertex', 'chatgpt'];
export const isCloudProvider = (provider: ModelProvider): provider is CloudProvider =>
  cloudProviders.some((name) => name === provider);

/** API roots and OAuth endpoints may have paths, but must not carry credentials or query parameters. */
const endpoint = (note: string) => text('', note, 0, 500, (value) => {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (value.startsWith('https://') && !url.username && !url.password && !/[?#]/.test(value)) return null;
  } catch (error) {
    // a malformed address is the problem reported below
    expected(error, TypeError);
  }
  return 'must be an HTTPS address without credentials, a query or a fragment';
});

/** An address that is only a host, like https://north.example.com (North and the Bedrock Runtime origin). */
const hostOnly = (address: string) => new URL(address).origin === address;

/** The shipped model names for the three tiers (decision: one setting for every service). */
const DEFAULT_TIERS = { fast: 'claude-haiku-5-5', standard: 'claude-sonnet-5-5', thorough: 'claude-opus-5-5' };

const uuidProblem = (value: string) => !value || /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)
  ? null : 'must be a UUID';
const awsRegionProblem = (value: string) => !value || /^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(value)
  ? null : 'must be an AWS region such as us-east-1';

// ---- the values -----------------------------------------------------------------------------------------------------

const outsideAccess = flag(false, 'Allow outside clients to connect to the host after rebuilding (#1739).');

const SPEC = {
  firm: {
    name: text(
      '[firm name]',
      'The firm name: questions the firm asks and responses it gives are stamped with it, ' +
        'and the deal memo carries it. Not set in Settings.',
      1,
      80,
    ),
    workstreams: words(
      [
        'Technical', 'Legal', 'Commercial', 'Financial', 'Structure', 'Insurance', 'Tax', 'Regulatory & Permits',
        'Real Estate', 'HR & Benefits', 'IT & Cyber', 'Antitrust & FDI', 'Compliance', 'Environmental & Social',
        'Other',
      ],
      'The workstreams a person and the model pick from, for findings and questions. Every list of them is A to Z ' +
        'whatever the order here, with "No workstream" last. A record keeps a name taken off this list.',
      1,
      40,
      pickName('No workstream'),
    ),
  },
  names: {
    service: label('Intelligence', 'What messages and exports call the model service ("Intelligence sign-in", '
      + '"Intelligence could not be reached"). Never a vendor\'s name. Empty or unusable: "Intelligence".'),
    aiContent: label('AI', 'What marks text the model wrote ("Drafted by AI", "AI draft, accepted by …", the AI tag, and the same in exports). Empty or unusable: "AI".'),
  },
  quotes: {
    wordText: choice<'document' | 'pdf'>(
      'document',
      "Where to match quotes for .docx, .docm, .doc, and .rtf files. " +
        "'document' uses the Word text and 'pdf' uses the shown page.",
      ['document', 'pdf'],
    ),
  },
  memo: {
    high: text(
      'Affects price, structure or whether the deal can close',
      'What a High risk means in the deal memo; ' +
        'the model rates each open finding against these three, not printed in the memo.',
      1,
      160,
    ),
    medium: text('Affects terms in the documents or the base case', 'What a Medium risk means in the deal memo.', 1, 160),
    low: text('No effect on terms', 'What a Low risk means in the deal memo.', 1, 160),
    riskWords: count(200, 'Most words in the write-up of one key risk in the deal memo. A longer one is sent back to '
      + 'be shortened, and kept as the model wrote it if it stays long.', 50),
    summaryWords: count(170, "Most words the model is asked to write in the memo's one-page summary; the summary and "
      + "its table must still fit the memo's first page.", 50),
    riskTitleWords: count(12, 'Most words the model is asked to use for the title of a risk in the deal memo.', 3),
    keyRisks: count(
      8,
      'Most High and Medium risks written out in the body of the deal memo; every High risk is, ' +
      'and the rest go to its appendix.',
      1,
    ),
  },
  north: {
    hostedTools: words([], "North's own tools, by their registry names, sent with the chat agent's tools in hybrid and native modes, so that North still reads the attached files: a call that lists tools does not use North's default tools. North's reference does not name them; `npm run ai:check -- north` lists the ones its agents show.", 0, 20),
  },
  gateway: {
    authorize: endpoint('The organization’s OAuth authorization endpoint.'),
    token: endpoint('The organization’s OAuth token endpoint.'),
    scope: text('', 'The OAuth scope or scopes that grant gateway access, separated by spaces.', 0, 500),
  },
  azure: {
    tenant: text('', 'The Microsoft Entra directory tenant ID.', 0, 36, uuidProblem),
  },
  bedrock: {
    region: text('', 'The AWS region of the Bedrock Runtime endpoint.', 0, 32, awsRegionProblem),
    probeModel: text('', 'An in-region Claude model supporting CountTokens. Empty uses models.standard.', 0, 200),
    ssoRegion: text('', 'The AWS region that hosts IAM Identity Center.', 0, 32, awsRegionProblem),
    startUrl: endpoint('The IAM Identity Center AWS access portal start URL.'),
    account: text('', 'The 12-digit AWS account ID assigned to the user.', 0, 12,
      (value) => !value || /^\d{12}$/.test(value) ? null : 'must be a 12-digit AWS account ID'),
    role: text('', 'The IAM Identity Center role or permission set assigned to the user.', 0, 64,
      (value) => !value || /^[\w+=,.@-]+$/.test(value) ? null : 'must be an AWS role name'),
  },
  models: {
    service: choice<ModelProvider>(
      'claude',
      'The model service: direct Claude or OpenAI, North, a gateway, Azure OpenAI, Bedrock, Vertex AI, ' +
        'or a ChatGPT account.',
      ['claude', 'north', 'openai', ...cloudProviders],
    ),
    address: endpoint(
      "The model service's API root, like https://models.example.com/v1, for North (the host only, like " +
        'https://north.example.com), OpenAI-compatible servers, a gateway, Azure OpenAI (ending in /openai/v1), ' +
        'Bedrock (the Runtime origin) and Vertex AI (ending in /publishers/anthropic/models). ' +
        'Not used by Claude or a ChatGPT account. Empty until set.',
    ),
    api: choice<'responses' | 'chat'>(
      'responses',
      "How the app asks an OpenAI-compatible server or gateway: 'responses' (the Responses API, which keeps a " +
        "chat's conversation on the server and reads documents of any kind by file id) or 'chat' (chat " +
        'completions, for a server without it: the app keeps the conversation and resends it, and documents other ' +
        'than PDFs go in the message as text).',
      ['responses', 'chat'],
    ),
    fast: text(DEFAULT_TIERS.fast, 'Model name for fast sorting and search, for whichever service is used.', 1, 200),
    standard: text(DEFAULT_TIERS.standard, 'Model name for answers and drafts, for whichever service is used.', 1, 200),
    thorough: text(
      DEFAULT_TIERS.thorough, 'Model name for the thorough fallback, for whichever service is used.', 1, 200,
    ),
    toolCalls: choice<'inline' | 'hybrid' | 'native'>(
      'inline',
      "How the chat agent calls its tools: 'inline' (asked for as JSON in the reply; the default), 'hybrid' (the " +
        "service's own tool calls, each result sent back as a user message, for a service that rejects tool results) " +
        "or 'native' (tool calls and tool results both). A model that refuses one steps down to the next.",
      ['inline', 'hybrid', 'native'],
    ),
  },
  picker: {
    fast: flag(
      true,
      'Offer Fast in chat and when choosing a preferred model. ' +
        'The model behind it is models.fast.',
    ),
    standard: flag(true, 'Offer Standard in the model picker. The model behind it is models.standard.'),
    thorough: flag(true, 'Offer Thorough in the model picker. The model behind it is models.thorough.'),
  },
  signIn: {
    sso: flag(true, "Offer single sign-on: available on supported providers."),
    apiKey: flag(true, 'Offer signing in with a provider API key or a North developer token.'),
    clientId: text('', 'Public OAuth client ID for gateway, Azure (a UUID), Vertex AI, or North sign-in.', 0, 300),
  },
  blackline: {
    pipeline: choice<'A' | 'B'>(
      'A',
      "A: for a model that may not see a blackline's strike-through and colors. B: for one that does.",
      ['A', 'B'],
    ),
  },
  search: {
    meaningSearch: flag(true, 'Rank documents, questions and findings by meaning on this PC.'),
    meaningModel: choice<MeaningModel>(
      'medium',
      'Small is faster and lighter. Medium is more accurate and is the default.',
      ['small', 'medium'],
    ),
    builtInSynonyms: flag(
      true,
      'Expand searches with the synonyms library and initials learned from file names. ' +
      'Off searches only the words given.',
    ),
  },
  debug: {
    usageLog: flag(
      true,
      'Keep a log on this PC of the tokens each run of model calls used. ' +
      'Off stops new runs being added; lines already there stay. ' +
      'Read it with the usage command.',
    ),
    usageLogBytes: count(
      20_000_000,
      'The most the usage log holds, in bytes. The log is kept in numbered files, a few at a time; a run that would ' +
      'take the newest past half of this, or all of them past this, starts a new file and deletes the oldest. ' +
      'The previous file goes too when it and the new run together pass this.',
      1_000,
    ),
    failureLog: flag(
      true,
      'Keep a debugging log on this PC with the error text reported by model calls. ' +
      'Off stops new entries being added. Read it with the failures command.',
    ),
    hostLogBytes: count(
      20_000_000,
      'The most the log files of hosts that have ended hold together, in bytes. Each host start writes its own file; ' +
      'the oldest files of ended hosts are deleted past this when a host starts.',
      1_000,
    ),
    failureLogBytes: count(
      20_000_000,
      'The most the failure log holds, in UTF-8 bytes. The log is kept in numbered files, a few at a time; a failure ' +
      'that would take the newest past half of this, or all of them past this, starts a new file and deletes the ' +
      'oldest. An entry too large alone is cut.',
      1_000,
    ),
  },
  limits: {
    meaningCacheBytes: count(384 * 1024 * 1024, 'Total bytes of document vectors kept warm for meaning search.', 0),
    meaningCacheDocumentBytes: count(8 * 1024 * 1024, 'Vector bytes kept warm per document.', 0),
    meaningIngestBatch: count(32, 'Meaning search windows sent before waiting for an acknowledgment.', 1),
    convertedWorkbooksKept: count(2, 'Workbook conversions kept for repeat import and spreadsheet reads.', 1),
    searchMemoMax: count(50, 'Deal search memos allowed before trimming to limits.searchMemoKept.', 1),
    searchMemoKept: count(25, 'Deal search memos kept after trimming.', 1),
    briefCacheMax: count(100, 'Deal briefs allowed before trimming to limits.briefCacheKept.', 1),
    briefCacheKept: count(50, 'Deal briefs kept after trimming.', 1),
    trackedChangesKept: count(50, 'Document change listings kept for repeat reads.', 0),
    workstreamReplyTokens: count(16, 'Estimated reply tokens per workstream item for sizing model requests.', 1),
    journalSlack: count(50, 'Extra journal entries allowed before pruning entries that are safe to remove.', 0),
    folderWatchFailedPolls: count(30, 'Consecutive failed polls before the folder watcher stops following a scan.', 1),
    fingerprintBytes: count(
      100_000_000,
      'The most the file fingerprint cache holds, in bytes. Over it, the oldest fingerprints are left out and their ' +
      'files are read and hashed again when next needed.',
      10_000,
    ),
    docsPerCall: count(
      8,
      'Documents given to one model call; a model reads only a handful of named documents well. ' +
        'A folder review reads this many at a time.',
      1,
    ),
    itemsPerCall: count(
      20,
      'Most checklist items the standard model is given in one call on documents a check already ' +
      'has.',
      1,
    ),
    checkBatch: count(4, 'Checklist items one run of the check agent works on together.', 1),
    inputTokens: count(180_000, 'Most tokens one model call may send, documents included. Batches of items are '
      + 'sized to fit and a chat is compacted before it outgrows it. Documents are read by the service, so the app '
      + 'cannot count them: a call the service refuses as too long is asked again with fewer of its drafts\' tracked '
      + 'changes listed, while it lists any, then with fewer documents or items, whatever this says.',
      4_000),
    outputTokens: count(32_000, 'Most tokens one model reply may hold. Sent with every call; work asked in batches is '
      + 'sized to fit, and a reply cut off anyway is asked again in smaller parts. A temporary hold until real reply '
      + 'sizes are measured (docs/decisions.md).', 1_000),
    storedFiles: count(500,
      "The app's own stored or locally cached model files. The least recently used go first.",
      10),
    unzippedMB: count(100,
      'Most mebibytes (1,048,576 bytes) of XML unpacked per direct Office read, across all requested parts. ' +
        'The workbook package editor applies the limit per extracted part. An Office file over the indexing limit is ' +
        'named as unread and retried, never saved as having no text.',
      1),
    compactAt: count(125_000, 'Tokens at which chat summarizes older research.', 20_000),
    compactShare: count(80, 'Percent of limits.inputTokens at which a long conversation is compacted, when that comes before limits.compactAt.', 30, 95),
    partShare: count(60, 'Percent of limits.outputTokens, and of limits.inputTokens, that a batch of items is sized to fill. The rest is margin: what an item takes is only estimated, and the prompt\'s own words and documents also count.', 20, 95),
    textShare: count(
      90,
      "Percent of Excel's 32,767-character cell limit that text a model writes is asked to stay within. Text that runs "
        + 'over it is sent back to be shortened, never cut.',
      50,
      99,
    ),
    checkReplyTokens: count(
      250,
      'About how many tokens the standard model\'s reply on one checklist item takes (a place and ' +
      'its quote, or a finding written up), to size a check\'s batches.',
      10,
    ),
    glanceReplyTokens: count(
      60,
      'The same for the fast model\'s quick look at one checklist item (the documents it rests on and the party each is about).',
      5,
    ),
    rewordReplyTokens: count(80, 'The same for one item\'s new wording on import.', 10),
    phraseReplyTokens: count(80, 'The same for one question to the counterparty drafted by Add all unresolved.', 10),
    ratingReplyTokens: count(25, 'The same for one finding\'s risk rating in the memo.', 5),
    charsPerToken: count(
      3,
      'Characters taken as one token when the app counts the text it sends (English averages about ' +
      'four, so three counts on the high side).',
      1,
    ),
    chatTurns: count(25,
      'About how many turns one run of the chat agent, in a chat or of the check agent on a batch of items, '
      + 'takes before it answers with what it has. At least two, so that a run can use a tool and then answer.', 2),
    aiRetries: count(2,
      'Times an AI call that failed, or gave an empty reply, is asked again quietly before the failure is shown, '
      + 'and a busy or dropped model service is asked again as often by the OpenAI-compatible, Claude and cloud '
      + 'connectors (North uses limits.busyTries and limits.dropTries). '
      + 'A service that cannot be reached is waited for instead.', 0),
    searchCalls: count(15,
      'About how many calls one search run in a chat makes before it returns what it found.',
      1),
    deepOfferPercent: count(20,
      'A check of everything by the standard model is offered when more than this percent of the sample it rechecked '
      + 'was overturned (so with the shipped sample of five, one is not enough and two are).',
      0, 100),
    dealOverlapPercent: count(10,
      'Another deal is shown as holding documents of this one when more than this percent of this deal\'s documents '
      + 'are also in other deals (the same file, by content, whatever its name).',
      0, 100),
    dealOverlapCommonIn: count(3,
      'A document this many other deals hold is common material, such as precedent forms every deal reads, '
      + 'and is not counted as shared.',
      2),
    dealOverlapLeast: count(2,
      'The fewest shared documents that show other deals as holding documents of this one (shipped at 2, so a '
      + 'single shared file never does).',
      1),
    dealOverlapMinutes: count(10,
      'Minutes before which the other deals holding documents of this one are worked out again, '
      + 'when its number of documents has not changed.',
      1),
    sameFolderSample: count(25,
      'How many of the documents recorded in a deal folder a PC reads in full, spread evenly through the folder, '
      + 'to tell whether a folder it finds is that folder. When no person is looking, the size of every document '
      + 'recorded there is checked as well.',
      1),
    samplePercent: count(0,
      'Percent of the ok items the fast model passes in a check that the standard model checks again as a sample, '
      + 'never fewer than limits.sampleLeast (shipped at 0 percent, so the sample is limits.sampleLeast items). '
      + 'Every flagged item is checked in full, and every open gap is searched for again.',
      0, 100),
    sampleLeast: count(5,
      'The fewest ok passes the standard model checks again as a sample (all of them when fewer passed).',
      1),
    receiptMinutes: count(10, 'Minutes a confirmation receipt can be approved after it is shown to an outside client.',
      1),
    searchPage: count(
      25,
      'Findings or questions one search of them gives the chat at a time; the chat asks for the next page. ' +
        'Documents come limits.docsPerCall a page.',
      5,
    ),
    folderDocs: count(
      200,
      'A folder the chat is asked to read is always read whole, a batch of limits.docsPerCall at a ' +
      'time; one with more documents than this is started only once the person says so.',
      8,
    ),
    describeAtOnce: count(4, 'Documents described at the same time in the background (one call each, a few at a '
      + 'time so reading the deal is not held up).', 1),
    sameAtOnce: count(4, 'Parts of the duplicate check, or of a list of points compared with the findings, asked at '
      + 'the same time.', 1),
    folderAtOnce: count(3, 'Batches of a folder review the chat agent reads at the same time.', 1),
    modelAtOnce: count(4, 'Check agent runs, and memo write-ups, asked at the same time. The app lowers this by half '
      + 'when the service says it is busy and raises it again by one after a run of calls it answers.', 1),
    checklistBatch: count(120, 'Most checklist items sent in one call when a list is brought in, reworded, merged or '
      + 'phrased; fewer when the output limit is small, and halved after a cut-off.', 10),
    sameBatch: count(3000, 'Most items asked about in one call of the duplicate check; a list this long or shorter is '
      + 'asked about whole, so the model compares each item with every other.', 100),
    issuesBatch: count(400, 'Most points titled and compared with the findings in one call; a list of deal size is one '
      + 'call.', 10),
    memoRateBatch: count(40, 'Most open findings rated for the deal memo in one call.', 5),
    heardBatch: count(50, 'Most responses the fast model is asked about in one call, to find which open findings each '
      + 'could change.', 5),
    arrivals: count(100, 'Most new documents put to the fast model in one question, to find which findings and '
      + 'items they could affect.', 10),
    sortPaths: count(150, 'Most document paths shown to the fast model in one call when it sorts out which documents '
      + 'are reports.', 10),
    titleWords: count(40, "How many words of a document's first page make its title in the search index. A change "
      + 'applies to documents indexed after it; those already indexed keep their title until read again.', 5),
    pagesCounted: count(2, "How many of a document's best pages its keyword rank adds up in the search index, "
      + 'so that a clause named on a contents page and on its own page both count.', 1),
    whyWords: count(20, 'Most words the model is asked to use for the one-sentence reason it gives with a suggested '
      + 'answer.', 5),
    titleMax: count(300, 'Most characters in the title a person gives a finding.', 50),
    dealNameMax: count(120, 'Most characters in the name of a deal, "Project " included. A recovered copy adds '
      + ' (recovered) to its name.', 40, 255),
    folderLabelMax: count(60, "Most characters in a deal folder's label.", 20, 255),
    undoKept: count(200, 'Settled operations kept for Undo. The journal may hold 50 more before the oldest are '
      + 'pruned; the last import of each deal is always kept.', 50),
    auditEntries: count(200, "Most entries of a record's change history read for its audit trail.", 10),
    folderChatsKept: count(30,
      'Folder reads the chat agent remembers (by conversation, folder and what it was read for), '
      + 'for a run of the app; the least recent are forgotten, and read again if asked for.', 5),
    openPdfsKept: count(20, 'Documents converted to PDF that are kept for the documents a person has open.', 1),
    historyTurns: count(6, 'Most recent messages of a chat sent to the model with the next question.', 1),
    describeTries: count(3,
      'Times a document the model cannot describe, or a look or read of it that cannot finish, is '
      + 'tried before it is left alone for good; it is still found by its path and its words. Later tries wait '
      + 'timings.describeRest, then five times as long after each failure.', 1),
    replyTries: count(5,
      'Times a reply to a person that could not be saved is tried again with its kept text before it '
      + 'is held for the person to retry.', 1),
    logRetries: count(40, 'Times a Q&A log file that is busy (open elsewhere) is tried again, timings.logRetryEvery '
      + 'apart, before the person is told.', 1),
    recordTries: count(3,
      "Times a finished folder look's counts are written to the deal again after another PC's change "
      + 'reached it first (timings.recordWait between tries).', 1),
    busyTries: count(3, 'Times a call to the model service that says it is busy is made in all, the first included, '
      + 'before the service counts as not reached.', 1),
    dropTries: count(2, 'Times a call to the model service that lost its connection is made again before the '
      + 'service counts as not reached.', 0),
    stuckParts: count(3, 'Parts of a model call cut off even when asked alone, one after another, after which a run '
      + 'stops asking.', 1),
    replanNow: count(10, 'Times a reply refused because another PC\'s change reached the folder first is planned again '
      + 'at once while more changes keep arriving.', 1),
  },
  timings: {
    busyFileWaits: retryWaits([25, 50, 100, 200, 300, 400], 'Successive waits before retrying a busy file.'),
    busyFileRest: time(10 * SECOND, 'How long a still-busy file is tried only once per access.', 0, DATE_MAX),
    heldSaveSettle: time(15 * MINUTE, 'How long an old incomplete save must be observed before release.', 0, DATE_MAX),
    draftGiveUp: time(15 * MINUTE, 'How long this PC observes another PC’s draft before giving it up.', 1),
    folderWatchStuck: time(10 * MINUTE, 'How long the folder watcher follows a scan without progress.', 1, DATE_MAX),
    attachmentGrace: time(10 * MINUTE, 'How long an attachment carry can hold a send while files sync.', 0, DATE_MAX),
    attachmentRetry: time(30 * SECOND, 'How long to wait before retrying an unresolved attachment carry.', 1),
    bootRetry: time(10 * SECOND, 'How long to wait before an offline probe or a failed startup read retry.', 1),
    recoveredDealRetry: time(30 * SECOND, 'How long to wait before retrying an unseen deal copy.', 1),
    hostHello: time(5 * SECOND, 'How long the local public host and its client wait to exchange hellos.', SECOND),
    hostStart: time(
      5 * MINUTE,
      'How long the program that starts a host waits for it to be ready, plus timings.hostHello, before it tells the ' +
      'host to end (SIGTERM, then SIGKILL after the stop wait). Opening the saved folder on a slow share is inside it. ' +
      'It must exceed twice timings.modelWait, the two model waits of the start-up session load.',
      5 * SECOND,
    ),
    hostStopGrace: time(
      30 * SECOND,
      'How long a host that was told to stop gives the work still running, beyond timings.modelWait (a token renewal ' +
      'already sent waits that long), before it exits anyway and logs what it left.',
      SECOND,
    ),
    roundLapse: time(
      15 * MINUTE,
      'A PC in a shared check that is quiet this long has gone; the others take its work.',
      1 * MINUTE,
    ),
    roundRenew: time(5 * MINUTE, 'How often a PC in a shared check says it is still there.', 10 * SECOND),
    roundWatch: time(10 * SECOND, 'How often a PC in a shared check looks at the shared log.', 1 * SECOND),
    roundRetryFirst: time(5 * SECOND, 'First wait before a failed piece of a shared check is tried again.', 1 * SECOND),
    roundRetryMax: time(1 * MINUTE, 'Longest wait between tries of a failed piece of a shared check.', 1 * SECOND),
    modelWait: time(
      2 * MINUTE,
      'How long a check, start-up, or account token renewal waits for the model service to answer. ' +
      'A shared check also caps its sign-in wait at this time before handing its part to the other PCs.',
      10 * SECOND,
    ),
    modelCall: time(
      10 * MINUTE,
      'How long one request to the model service may take, reply included, before it counts as the ' +
      'service not being reached (the check then carries on later). No connector streams, so a ' +
      'long reply on a slow model must arrive whole within it. This is also the local meaning search ' +
      'worker’s inactivity window while it has work it can run and each request’s wait for a replacement.',
      2 * MINUTE,
    ),
    modelRetryEvery: time(5 * MINUTE, 'After that, how often the check tries again in the background.', 30 * SECOND),
    aiRetryWait: time(
      2 * SECOND,
      'Wait before a failed AI call is asked again; it doubles each time (limits.aiRetries).',
      1 * SECOND,
    ),
    describeLapse: time(
      15 * MINUTE,
      "A PC's claim to describe a document lapses after this, unless renewed.",
      1 * MINUTE,
    ),
    describeRenew: time(5 * MINUTE, 'How often a PC renews its claim while it describes.', 10 * SECOND),
    indexRetryFirst: time(
      5 * SECOND,
      'First wait before indexing tries an unreachable data room again; it doubles each time.',
      1 * SECOND,
    ),
    folderIdle: time(
      30 * DAY,
      "How long a PC's folder access report counts for determining whether a closed folder was read elsewhere.",
      1 * DAY,
      DATE_MAX,   // only used as a date, never as a timer delay
    ),
    indexRetryMax: time(15 * MINUTE, 'Longest wait between indexing tries.', 10 * SECOND),
    folderWait: time(
      2 * MINUTE,
      "As the app opens, how long it keeps looking for deal folders it cannot open (a slow network " +
      "drive) before it says so.",
      10 * SECOND,
    ),
    folderRetryEvery: time(15 * SECOND, 'How often it looks again during that wait.', 1 * SECOND),
    folderCheck: time(
      5 * MINUTE,
      "How often each PC lists the folders of its deals (names, sizes and dates; nothing is " +
      "opened) to find documents added, changed or removed since they were read; closed deals are " +
      "left out. Also done when a deal is opened and before each check.",
      1 * MINUTE,
    ),
    checkFolderWait: time(
      2 * MINUTE,
      'How long a check waits for documents it has just found in the data room to be read before ' +
      'it starts without them; they are checked once they are read.',
      10 * SECOND,
    ),
    convertWait: time(2 * MINUTE,
      'How long converting one document to PDF (a Word, PowerPoint or spreadsheet file) may '
      + 'take before it counts as failed; a failed read is tried again the next time the document is read.',
      10 * SECOND),
    describeRest: time(MINUTE, 'Wait after a document could not be described, before it is tried again (and five times '
      + 'as long after each further failure; see limits.describeTries).', 10 * SECOND),
    processWait: time(5 * MINUTE, 'How long an uploaded file may be processed by the model service before it counts as '
      + 'failed.', 10 * SECOND),
    recordWait: time(2 * SECOND,
      "Wait before a finished folder look's counts are written to the deal again.", SECOND),
    replyRetryFirst: time(5 * SECOND, 'First wait before a reply that could not be saved is tried again; it doubles '
      + 'each time up to timings.replyRetryMax.', SECOND),
    replyRetryMax: time(MINUTE, 'Longest wait between tries of a reply that could not be saved.', MINUTE),
    logRetryEvery: time(30 * SECOND,
      'Q&A log polling, app edit settling, and busy log retry interval (limits.logRetries).', SECOND),
  },
  lists: {
    searchFiller: words([
      'the', 'and', 'for', 'are', 'was', 'were', 'not', 'any', 'has', 'had', 'its', 'all', 'can', 'did', 'how', 'who', 'why', 'but', 'you', 'our', 'out', 'say', 'says', 'said',
      'each', 'more', 'most', 'some', 'than', 'then', 'them', 'they', 'been', 'being', 'will', 'still', 'what', 'which', 'where', 'when', 'does', 'have', 'that', 'this', 'with',
      'from', 'about', 'please', 'confirm', 'provide', 'there', 'their', 'would', 'should', 'could', 'into', 'under',
      'between', 'of', 'to', 'in', 'on',
      'at', 'by', 'is', 'it', 'as', 'an', 'or', 'be', 'we', 'no', 'do', 'if', 'so', 'up', 'us', 'he', 'me', 'my',
    ], 'Filler words left out when a question is matched to documents (lower case).', 0, 2000),
    indexFiller: words(`a about above after again against all also am an and any are aren as at be because been before being below between both but by
can cannot could couldn did didn do does doesn doing don down during each either else etc ever every few for from further had hadn has hasn have haven having he her here hers herself him himself his how however
i if in into is isn it its itself just let ll may me might more most much must mustn my myself no nor not now of off on once one only onto or other others ought our ours ourselves out over own per
re same shan she should shouldn so some such than that the their theirs them themselves then there these they this those through thus to too under until up upon us ve very was wasn we were weren what when where
whether which while who whom whose why will with within without won would wouldn yes yet you your yours yourself yourselves
shall hereby herein hereof hereto hereunder thereof thereto therein thereby thereunder whereas whereby pursuant including include includes included
page pages www http https com`.split(/\s+/),
    "Filler words left out of a document's most-used words when it is indexed (lower case).", 0, 2000),
    synonyms: groups([
      ['PPA', 'power purchase agreement', 'offtake agreement', 'energy purchase agreement'],
      ['EPC', 'EPC contract', 'engineering procurement and construction contract', 'turnkey construction contract'],
      ['O&M', 'O&M agreement', 'operation and maintenance agreement', 'operations and maintenance agreement'],
      ['LTSA', 'long-term service agreement', 'long term services agreement'],
      ['SHA', 'shareholders agreement', "shareholders' agreement"],
      ['JVA', 'joint venture agreement'],
      ['SPA', 'share purchase agreement', 'stock purchase agreement'],
      ['MIPA', 'membership interest purchase agreement'],
      ['ECCA', 'equity capital contribution agreement'],
      ['ICA', 'intercreditor agreement', 'intercreditor deed'],
      ['facility agreement', 'facilities agreement', 'credit agreement', 'loan agreement'],
      ['direct agreement', 'consent and agreement', 'consent to collateral assignment'],
      ['ISDA', 'ISDA master agreement', 'hedging agreement', 'swap agreement'],
      ['DSRA', 'debt service reserve account'],
      ['DSCR', 'debt service cover ratio', 'debt service coverage ratio'],
      ['LLCR', 'loan life cover ratio', 'loan life coverage ratio'],
      ['PLCR', 'project life cover ratio', 'project life coverage ratio'],
      ['conditions precedent', 'condition precedent', 'CP checklist'],
      ['COD', 'commercial operation date', 'commercial operations date'],
      ['liquidated damages', 'delay liquidated damages', 'performance liquidated damages'],
      ['NTP', 'notice to proceed'],
      ['information memorandum', 'offering memorandum', 'confidential information memorandum'],
      ['independent engineer', "lenders' technical advisor", 'lenders technical adviser'],
      ['insurance advisor', "lenders' insurance advisor", 'insurance adviser', 'insurance consultant'],
      ['market advisor', 'market adviser', 'market consultant'],
      ['market study', 'market report'],
      ['ESIA', 'environmental and social impact assessment'],
      ['EIA', 'environmental impact assessment'],
      ['ESAP', 'environmental and social action plan'],
      ['KYC', 'know your customer'],
      ['NDA', 'non-disclosure agreement', 'confidentiality agreement'],
      ['term sheet', 'heads of terms'],
      ['PCG', 'parent company guarantee', 'parent company guaranty', 'parent guarantee'],
      ['letter of credit', 'standby letter of credit', 'SBLC'],
      ['LGIA', 'large generator interconnection agreement', 'interconnection agreement', 'grid connection agreement'],
      ['ground lease', 'land lease', 'solar lease', 'wind lease', 'lease agreement'],
      ['financial model', 'base case model', 'banking case'],
      ['model audit report', 'model audit'],
      ['legal opinion', 'capacity opinion', 'enforceability opinion'],
      ['tax equity', 'partnership flip', 'tax equity investment agreement'],
      ['PTC', 'production tax credit'],
      ['renewable energy certificate', 'renewable energy credit'],
      ['PILOT', 'payment in lieu of taxes'],
      ['FERC', 'Federal Energy Regulatory Commission'],
      ['MBR', 'market-based rate authority'],
      ['QF', 'qualifying facility'],
      ['articles of association', 'memorandum and articles', 'constitutional documents'],
      ['certificate of incorporation', 'certificate of formation'],
      ['LLC agreement', 'limited liability company agreement'],
      ['board minutes', 'board resolutions'],
      ['security agreement', 'security and pledge agreement'],
      ['pledge agreement', 'equity pledge'],
      ['mortgage', 'deed of trust'],
      ['accounts agreement', 'account bank agreement', 'depositary agreement'],
      ['energy yield assessment', 'wind resource assessment', 'solar resource assessment', 'resource assessment'],
      ['technical due diligence report', "independent engineer's report"],
      ['legal due diligence report', 'legal DD report'],
      ['insurance due diligence report', 'insurance report'],
    ], 'The synonyms and abbreviations library: each group names one thing. ' +
      'Unless search.builtInSynonyms is off, a search expands abbreviations to their long forms.', ORDINARY, AMBIGUOUS),
    relationWords: words(['schedule', 'sch', 'sched', 'exhibit', 'exh', 'ex', 'annex', 'annexure', 'appendix', 'app', 'attachment', 'att', 'amendment', 'amend', 'amdt', 'supplement', 'supp',
      'supplemental indenture', 'side letter', 'joinder', 'waiver', 'novation', 'addendum', 'rider', 'change order', 'co', 'pco', 'variation order', 'variation', 'vo', 'signature page',
      'omnibus amendment', 'waiver and amendment', 'deed of amendment', 'deed of variation', 'amendment agreement', 'amendment and restatement agreement', 'supplemental agreement',
      'supplemental deed', 'deed of novation', 'novation agreement', 'joinder agreement'],
      'Words that name a part of an agreement or a change to it (lower case, singular), ' +
      'used to tell agreement names from related document names in draft grouping.', 1, 200),
    instrumentWords: words(['agreement', 'contract', 'lease', 'deed', 'guarantee', 'guaranty', 'policy', 'permit', 'license', 'licence', 'bond', 'opinion', 'easement', 'mortgage', 'indenture',
      'debenture', 'charge', 'note', 'fee letter', 'letter of credit', 'confirmation', 'certificate of incorporation', 'certificate of formation', 'estoppel', 'consent', 'notice to proceed'],
      'Words that name an instrument (lower case, singular), used to distinguish instrument titles ' +
      'from periodic record titles in draft grouping.', 1, 200),
    seriesWords: words(['report', 'minutes', 'log', 'statement', 'accounts', 'invoice', 'notice of borrowing', 'borrowing request', 'drawdown request', 'request for information', 'rfi', 'letter',
      'correspondence', 'return', 'certificate of insurance', 'newsletter', 'update', 'sheet', 'photo', 'photograph', 'drawing'],
      'Kinds of periodic or running records (lower case, singular), used to identify report titles ' +
      'in draft grouping.', 1, 200),
    partWords: words(['phase', 'parcel', 'tract', 'lot', 'unit', 'site', 'block', 'wtg', 'turbine', 'holdco', 'project', 'plant', 'investor', 'title', 'register', 'account', 'pad', 'building',
      'area', 'zone', 'trade', 'landowner', 'lender', 'bank', 'spv'],
      'Words after which a number names a part (lower case), used to keep labels such as Parcel 12 and WTG 07 ' +
      'with their reports in draft grouping.', 1, 200),
  },
  colors: {
    neutral: color('#606469', 'Base hue and chroma for the deal memo’s paper and neutral ink.'),
    red: color('#a8392a', 'Base hue and chroma for a High risk rating in the deal memo.'),
  },
  host: {
    outsideAccess,
    sharedFolder: text('Punchlist', "The folder inside the person's OneDrive that holds the team's shared records; every PC must use the same name.", 1, 64, folderName),
    trimEvery: time(
      10 * MINUTE,
      "How often each PC checks the model service's file store and removes the least recently used " +
      "files over the limit.",
      1 * MINUTE,
    ),
  },
};

/** The values a provider's single sign-on needs, as control paths. */
const ssoFields = {
  gateway: ['gateway.authorize', 'gateway.token', 'signIn.clientId', 'gateway.scope'],
  azure: ['azure.tenant', 'signIn.clientId'],
  bedrock: ['bedrock.ssoRegion', 'bedrock.startUrl', 'bedrock.account', 'bedrock.role'],
  vertex: ['signIn.clientId'],
  chatgpt: [],
} as const;

const valueAt = (c: Control, path: string): unknown => {
  const [group, key] = path.split('.');
  return (c as unknown as Record<string, Record<string, unknown>>)[group][key];
};

/** The ChatGPT account service's address is fixed in code (src/backend/chatgptRoute.ts); the rest use it. */
const needsAddress = (provider: CloudProvider) => provider !== 'chatgpt';

/** Offer account sign-in only when its service is selected and single sign-on is enabled (North also needs a client). */
export const accountSignInOn = (c: Pick<Control, 'models' | 'signIn'>) =>
  c.signIn.sso && (c.models.service === 'chatgpt' || (c.models.service === 'north' && !!c.signIn.clientId));

/** Whether the account sign-in is the North one rather than the ChatGPT one. */
export const northAccountSignIn = (c: Pick<Control, 'models'>) => c.models.service === 'north';

function cloudProblem(c: Control): string | null {
  const provider = c.models.service;
  if (!isCloudProvider(provider)) return null;
  const required: string[] = needsAddress(provider) ? ['models.address'] : [];
  if (provider === 'bedrock') required.push('bedrock.region');
  if (c.signIn.sso) required.push(...ssoFields[provider]);
  const missing = required.filter((path) => !valueAt(c, path));
  if (missing.length) return `models.service '${provider}' needs ${missing.join(', ')} set`;
  const azureIdProblem = provider === 'azure' ? uuidProblem(c.signIn.clientId) : null;
  if (azureIdProblem) return `signIn.clientId ${azureIdProblem} with azure`;
  if (!needsAddress(provider)) return null;
  if (provider === 'bedrock' && !hostOnly(c.models.address)) {
    return 'models.address must be a host name only with bedrock, like https://bedrock-runtime.us-east-1.amazonaws.com';
  }
  const path = new URL(c.models.address).pathname.replace(/\/$/, '');
  if (provider === 'azure' && path !== '/openai/v1') return 'models.address must end in /openai/v1 with azure';
  const vertexRoot = /^\/v1\/projects\/[\w-]+\/locations\/[\w-]+\/publishers\/anthropic\/models$/;
  if (provider === 'vertex' && !vertexRoot.test(path)) {
    return 'models.address must include /v1/projects/PROJECT/locations/LOCATION/publishers/anthropic/models ' +
      'with vertex';
  }
  return null;
}

/** Checks between values, which no one value can make alone. Each returns what is wrong, or null. */
const ACROSS: ((c: Control) => string | null)[] = [
  (c) => c.picker.fast || c.picker.standard || c.picker.thorough ? null : 'picker.fast, picker.standard and picker.thorough cannot all be off: the model picker needs one',
  (c) => c.signIn.sso || c.signIn.apiKey ? null : 'signIn.sso and signIn.apiKey cannot both be off, or nobody could sign in',
  cloudProblem,
  (c) => c.timings.hostStart > 2 * c.timings.modelWait ? null
    : 'timings.hostStart must exceed twice timings.modelWait',
  // The host waits these sums on one timer each (`connect.ts`, `main.ts`), and a timer cannot hold more.
  (c) => c.timings.hostStart + c.timings.hostHello <= TIMER_MAX ? null
    : 'timings.hostStart plus timings.hostHello must not pass the longest timer, 2,147,483,647 ms',
  (c) => c.timings.modelWait + c.timings.hostStopGrace + c.timings.hostHello <= TIMER_MAX ? null
    : 'timings.modelWait plus timings.hostStopGrace plus timings.hostHello must not pass the longest timer, '
      + '2,147,483,647 ms',
  // Direct services without account sign-in still require a key.
  (c) => c.models.service !== 'chatgpt' || !c.signIn.apiKey ? null
    : "signIn.apiKey must be off with models.service 'chatgpt': it signs in with the account",
  (c) => isCloudProvider(c.models.service) || c.signIn.apiKey
    || (c.models.service === 'north' && c.signIn.sso && !!c.signIn.clientId) ? null
    : `signIn.apiKey cannot be off with models.service '${c.models.service}': that service requires an API key`,
  (c) => c.models.service !== 'north' && c.models.service !== 'openai' || c.models.address ? null
    : `models.service '${c.models.service}' needs models.address set`,
  // North takes the host only, like https://north.example.com
  (c) => c.models.service !== 'north' || !c.models.address || hostOnly(c.models.address) ? null
    : 'models.address must be a host name only with north, like https://north.example.com',
  (c) => c.limits.searchMemoKept <= c.limits.searchMemoMax ? null
    : 'limits.searchMemoKept must not exceed limits.searchMemoMax',
  (c) => c.limits.briefCacheKept <= c.limits.briefCacheMax ? null
    : 'limits.briefCacheKept must not exceed limits.briefCacheMax',
  (c) => c.limits.outputTokens < c.limits.inputTokens ? null : 'limits.outputTokens must be less than limits.inputTokens',
  (c) => c.timings.roundRenew < c.timings.roundLapse ? null : 'timings.roundRenew must be shorter than timings.roundLapse, or a live PC would be taken for gone',
  (c) => c.timings.describeRenew < c.timings.describeLapse ? null : 'timings.describeRenew must be shorter than timings.describeLapse',
  (c) => c.timings.roundRetryMax >= c.timings.roundRetryFirst ? null : 'timings.roundRetryMax must be at least timings.roundRetryFirst',
  (c) => c.timings.indexRetryMax >= c.timings.indexRetryFirst ? null : 'timings.indexRetryMax must be at least timings.indexRetryFirst',
];

// ---- reading and checking -------------------------------------------------------------------------------------------

type Spec = Record<string, Record<string, Entry<unknown>>>;
type Values<S extends Spec> = { readonly [G in keyof S]: { readonly [K in keyof S[G]]: S[G][K] extends Entry<infer T> ? T : never } };
export type Control = Values<typeof SPEC>;

/** the plain values of a spec, frozen so no code changes one while the app runs */
function valuesOf<S extends Spec>(spec: S): Values<S> {
  const deepFreeze = <T>(v: T): T => { if (v && typeof v === 'object') { for (const x of Object.values(v)) deepFreeze(x); Object.freeze(v); } return v; };
  return deepFreeze(Object.fromEntries(Object.entries(spec).map(([g, entries]) => [g, Object.fromEntries(Object.entries(entries).map(([k, e]) => [k, e.value]))]))) as Values<S>;
}

/** Every value the app reads from this file. */
export const control: Control = valuesOf(SPEC);

/** a name from the control file as it can be shown: trimmed, 1 to 40 characters, no line breaks, control characters or
 * angle brackets; anything else gives the default, so a slip in the control file never shows broken text */
export function shownName(v: unknown, fallback: string): string {
  if (typeof v !== 'string') return fallback;
  const t = v.trim();
  return t.length >= 1 && t.length <= 40 && !/[\u0000-\u001f\u007f<>]/.test(t) ? t : fallback;
}
/** what the model service is called in output (control: names.service) */
export const SERVICE = shownName(control.names.service, 'Intelligence');
/** what marks text the model wrote (control: names.aiContent) */
export const AI_LABEL = shownName(control.names.aiContent, 'AI');

/** The one-line note on each value, by its path ("limits.docsPerCall"), for anyone who wants to show them. */
export const notes: Record<string, string> = Object.fromEntries(Object.entries(SPEC as Spec).flatMap(([g, entries]) => Object.entries(entries).map(([k, e]) => [`${g}.${k}`, e.note])));

/** What is wrong with one value; a value its own check cannot read is reported with what the check said. */
function problemOf(entry: { problem(value: unknown): string | null }, value: unknown): string | null {
  try {
    return entry.problem(value);
  } catch (error) {
    return `is not the right kind of value (${errorText(error)})`;
  }
}

/**
 * What is wrong with the control file, one line per value: empty when every value is in range. `values` stands in for
 * the file's own in tests; a value missing from it, or of the wrong kind, is reported like one out of range.
 */
export function checkControl(values: Control = control): string[] {
  const out: string[] = [];
  for (const [g, entries] of Object.entries(SPEC as Spec)) for (const [k, e] of Object.entries(entries)) {
    const v = (values as unknown as Record<string, Record<string, unknown> | undefined>)[g]?.[k];
    const p = v === undefined ? 'is missing' : problemOf(e, v);
    if (p) out.push(`${g}.${k} ${p}.`);
  }
  if (!out.length) for (const rule of ACROSS) { const p = rule(values); if (p) out.push(`${p}.`); }
  return out;
}

/** Stop with every problem in the control file named, or do nothing when it is fine. Call first thing at start. */
export function assertControl(values: Control = control): void {
  const problems = checkControl(values);
  if (problems.length) throw new Error(`The control file (src/control.ts) has ${problems.length === 1 ? 'a value' : 'values'} out of range. Fix and rebuild:\n${problems.map((p) => `- ${p}`).join('\n')}`);
}
