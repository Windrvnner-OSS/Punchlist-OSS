/**
 * The bridge between the desktop app's window and its backend, which runs in Electron's main process.
 *
 * Both sides share the list below of what may cross: each service the Store uses and the methods it may call on it.
 * The main process serves them (src/desktop/host.ts `serve`); the window builds its services from them here
 * (`bridged`). The renderer gets the listed methods and may read a local import only after selecting it.
 *
 * The rules from docs/architecture.md that this file keeps:
 * - Every bridged method resolves to a `Result`. If the main process cannot be reached (the call rejects), the method
 *   resolves to `unreachable`, because the app has no handler for a rejected promise.
 * - The entire Result crosses the bridge, including fields such as rankDocuments index status on failure.
 * - An optional method the backend leaves out is left out here too, so its feature hides rather than fails.
 * - Repository, conversation, and local changes arrive over the watch channel.
 * - Window data writes are acknowledged synchronously so a close can wait for them.
 * - `fs.pathFor` answers synchronously (Electron's webUtils, in the preload).
 */
import type { ViewChange, ViewEffect, ViewSnapshot } from '../app/hostChanges';
import { failedAs, fail } from '../domain/result';
import type { Repository, AiService, DocumentService, SpreadsheetCodec, Session, ConversationStore, FileSystem, SharedPlace, AiSignIn, QaLogFiles } from '../ports';

/** every service and method the window may call in the main process */
export const BRIDGED = {
  // #1739: The window checks for new local work between the two Delete Deal confirmations.
  repo: ['get', 'list', 'transaction', 'audit', 'sync', 'recover', 'seen', 'checkLocalSeen'],
  ai: [
    'answer', 'research', 'stop', 'draft', 'reassess', 'dealBrief', 'memo', 'gaps', 'addresses', 'suggestQuestion',
    'covers', 'merge', 'layout', 'reword', 'sameMeaning', 'phrase', 'issuesList', 'checkAll', 'checked', 'responses',
    'progress', 'checklist', 'readList', 'rankDocuments',
  ],
  docs: [
    'scanFolder', 'index', 'poll', 'freshen', 'page', 'attach', 'carryAttached', 'unsendable', 'cached', 'list',
    'drafts', 'families', 'queueFamilyDescriptions', 'places', 'findFolders', 'locateTop', 'placeFolders', 'sameRoom',
  ],
  sheets: ['read', 'write', 'document', 'text'],
  qaLogs: ['read', 'save', 'create', 'settle'],
  session: ['load'],
  local: ['snapshot', 'put', 'warnings'],
  keptImports: ['read', 'write'],
  conversations: ['load', 'save', 'saveSuggested', 'loadSuggested'],
  fs: ['pickFolders', 'readPath', 'save', 'pickSave', 'writePicked', 'openPicked'],
  place: ['get', 'pick', 'use'],
  signin: ['status', 'signIn', 'paste'],
} as const satisfies Record<string, readonly string[]>;
export type ServiceName = keyof typeof BRIDGED;
/** the services whose changes the main process sends to the window as they happen */
export const WATCHED = ['repo', 'conversations', 'local'] as const;
export type Watched = (typeof WATCHED)[number];

/** Which of the listed methods the backend really has, per service. A service it does not have at all is absent. */
export type Available = Partial<Record<ServiceName, string[]>>;

/** What the preload puts on `window.punchlist`: the whole of the window's reach into the main process. */
export interface BridgeApi {
  /** which services and methods the backend has (asked once, before the Store is made) */
  describe(): Promise<Available>;
  /** Whether this native document still owns its folder generation. */
  active?(): boolean;
  call(service: ServiceName, method: string, args: unknown[]): Promise<unknown>;
  /** listen for changes the main process sends; returns a function that stops listening */
  on(service: Watched, listener: (change: unknown) => void): () => void;
  /** the path of a file dropped or picked in the window */
  pathFor(file: File): string;
  /** Durably write window data before the renderer can go away (#825). */
  persist(service: 'local' | 'keptImports', method: 'put' | 'write', args: unknown[]): unknown;
}

export interface PrivateViewRequest {
  action: 'attachView' | 'detachView';
  subscriptionId: string;
}

export type PrivateViewEvent =
  | { kind: 'change'; change: ViewChange }
  | { kind: 'snapshot'; snapshot: ViewSnapshot; events: ViewEffect[] }
  | { kind: 'invalidated' }
  | { kind: 'suspended' }
  | { kind: 'unavailable' };

export type PrivateViewFrame =
  | { kind: 'response'; id: string; payload: unknown }
  | { kind: 'event'; topic: string; payload: PrivateViewEvent };

/** The owner supplies this capability only on an established private bridge. */
export interface PrivateViewBridge {
  request(payload: PrivateViewRequest): Promise<unknown>;
  receive(subscriptionId: string, listener: (event: unknown) => void): () => void;
  onLoss(listener: (error: unknown) => void): () => void;
}

export interface BridgedServices {
  repo: Repository; ai: AiService; docs: DocumentService; session: Session; fs: FileSystem;
  sheets?: SpreadsheetCodec; qaLogs?: QaLogFiles; conversations?: ConversationStore; place?: SharedPlace; signin?: AiSignIn;
}

const unreachable = (error: unknown) => failedAs('unreachable', 'The app’s backend could not be reached', error);

/**
 * One service's methods, as far as the backend has them, each turning a rejected call into `unreachable` that keeps
 * the text of what was thrown (#1646).
 */
function side(api: BridgeApi, service: ServiceName, have: string[]): Record<string, (...args: unknown[]) => Promise<unknown>> {
  const out: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const m of BRIDGED[service] as readonly string[]) {
    if (!have.includes(m)) continue;
    out[m] = async (...args) => {
      try {
        const r = await api.call(service, m, args);
        // a Result has a boolean `ok`; anything else means the other side broke its contract, which the app reads as a failure
        return r && typeof r === 'object' && typeof (r as { ok?: unknown }).ok === 'boolean' ? r : fail({ kind: 'failed', message: 'The app’s backend gave an answer this window cannot read.' });
      } catch (error) {
        return unreachable(error);
      }
    };
  }
  return out;
}

/** The window's services, built on the bridge. `available` is what `api.describe()` returned. */
export function bridged(api: BridgeApi, available: Available): BridgedServices {
  const of = (s: ServiceName) => side(api, s, available[s] ?? []);
  const watch = (s: Watched) => (onChange: (change: never) => void) => api.on(s, onChange as (change: unknown) => void);
  const fsSide = of('fs');
  return {
    repo: { ...of('repo'), watch: watch('repo') } as unknown as Repository,
    ai: of('ai') as unknown as AiService,
    docs: of('docs') as unknown as DocumentService,
    session: of('session') as unknown as Session,
    fs: {
      pickFolders: (fsSide.pickFolders as FileSystem['pickFolders']) ?? null,
      pathFor: (file: File) => api.pathFor(file),
      ...(fsSide.readPath ? { readPath: fsSide.readPath as FileSystem['readPath'] } : {}),
      save: (fsSide.save as FileSystem['save']) ?? (async () => fail({ kind: 'failed', message: 'Couldn’t save the file' })),
      ...(fsSide.pickSave && fsSide.writePicked ? { pickSave: fsSide.pickSave as FileSystem['pickSave'], writePicked: fsSide.writePicked as FileSystem['writePicked'], ...(fsSide.openPicked ? { openPicked: fsSide.openPicked as FileSystem['openPicked'] } : {}) } : {}),
    },
    ...(available.sheets ? { sheets: of('sheets') as unknown as SpreadsheetCodec } : {}),
    ...(available.qaLogs ? { qaLogs: of('qaLogs') as unknown as QaLogFiles } : {}),
    ...(available.place ? { place: of('place') as unknown as SharedPlace } : {}),
    ...(available.signin ? {
      signin: Object.assign(of('signin'), {
        methods: { sso: available.signin.includes('signIn'), apiKey: available.signin.includes('paste') },
      }) as unknown as AiSignIn,
    } : {}),
    ...(available.conversations ? { conversations: { ...of('conversations'), watch: watch('conversations') } as unknown as ConversationStore } : {}),
  };
}
