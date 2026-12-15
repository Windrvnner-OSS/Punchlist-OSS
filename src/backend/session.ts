/**
 * Who is using the app and which models are on offer.
 *
 * The name comes from the model service, or from the PC's signed-in user when the service cannot say. The models on
 * offer are the three tiers, by their generic names only (Fast, Standard, Thorough; never a vendor's or a model's own
 * name): which model each tier is comes from the service (control: models), and which tiers are offered from
 * control.picker.
 * The time the app was last opened, and the name shown while nobody is signed in, are kept in a small local file.
 */
import os from 'node:os';
import { ok, fail, signedOut } from '../domain/result';
import type { Session } from '../ports';
import type { ModelService } from './service';
import type { Folder } from './logRepository';
import { SERVICE, control } from '../control';
import { noted } from '../ports/errorNotes';
import { isObject } from './lenient';
import { readLocalDataFile, writeLocalDataFile } from './localDataFile';
import { causeOf, failure, quotaFailure } from './aiFailure';

const TIERS = [['fast', 'Fast'], ['standard', 'Standard'], ['thorough', 'Thorough']] as const;

/** First letter of the first and last whitespace-separated word, as Open WebUI's generateInitialsImage does */
export const initialsOf = (name: string) => {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? '';
  const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
  return (first + last).toUpperCase();
};

const PROFILE = 'profile.json';
type Profile = Record<string, unknown> & { lastSeen?: string; name?: string };

function decodeProfile(text: string | null): Profile {
  const value: unknown = JSON.parse(text ?? '{}');
  if (!isObject(value)) throw new Error('The saved profile is not an object');
  if (value.name !== undefined && typeof value.name !== 'string') throw new Error('The saved profile name is not text');
  if (value.lastSeen !== undefined && typeof value.lastSeen !== 'string') {
    throw new Error('The saved last-seen date is not text');
  }
  return value as Profile;
}

export function nodeSession(o: {
  service: Pick<ModelService, 'whoami' | 'models'>;
  local: Folder;
  signedIn?: () => string;
  clock?: () => string;
  picker?: { fast: boolean; standard: boolean; thorough: boolean };
  waitMs?: number;
  /** Whether credential loss, rather than service connectivity, explains a refused model read. */
  signedOut?: () => boolean;
  /** whether someone is signed in right now: when nobody is, start-up does not wait (the app opens read-only) */
  signedInNow?: () => boolean;
}): Session {
  const clock = o.clock ?? (() => new Date().toISOString());
  const capped = <T,>(request: Promise<T>): Promise<T> => {
    const limit = o.waitMs ?? control.timings.modelWait;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('no answer yet')), limit);
    });
    return Promise.race([request, late]).finally(() => clearTimeout(timer));
  };
  const signedIn = o.signedIn ?? (() => os.userInfo().username);
  const read = () => {
    try {
      return readLocalDataFile(o.local, PROFILE, decodeProfile,
        (message) => noted(new Error(message), 'recovering the saved profile'));
    } catch (error) {
      noted(error, 'reading the profile');
      return undefined;
    }
  };
  const save = (profile: Profile, what: string) => {
    try {
      writeLocalDataFile(o.local, PROFILE, JSON.stringify(profile));
    } catch (error) {
      noted(error, what);
    }
  };
  let before: string | null = null;                              // when the app was last opened before this run
  /** the session of an app opened without the model service: the person last seen here and no models */
  function openedLocally() {
    const profile = read();
    let name = profile?.name ?? '';
    if (!name) {
      try {
        name = signedIn();
      } catch (error) {
        noted(error, 'reading who is signed in');
        name = '';
      }
    }
    if (before === null) {
      const now = clock();
      before = profile?.lastSeen ?? now;
      if (profile) save({ ...profile, lastSeen: now }, 'saving the last-seen date');
    }
    return ok({ user: { name, initials: initialsOf(name) }, lastSeen: before, models: [], defaultModel: '' });
  }
  return {
    offline: openedLocally,
    async load() {
      // nobody signed in: the app opens read-only (decisions: "Intelligence sign-in") as the person last seen here, with no
      // models until someone signs in and the host reloads the session
      if (o.signedInNow && !o.signedInNow()) return openedLocally();
      let offered: Awaited<ReturnType<ModelService['models']>>;
      try {
        offered = await capped(o.service.models());
      } catch (error) {
        // a saved sign-in whose renewal needed a new approval ended the wait: the app opens signed out, read-only (#1739)
        if (o.signedInNow && !o.signedInNow()) return openedLocally();
        if (!o.signedOut?.()) return failedSession(error);
        return fail(signedOut('Nobody is signed in. Run punchlist login.'));
      }
      // Decision (#1739): a service that lists no models counts as an outage, so the host opens offline and retries
      if (!offered.models.length) return fail({ kind: 'unreachable', message: `${SERVICE} offers no models.` });
      let name = '';
      try {
        name = (await capped(o.service.whoami())).name.trim();
      } catch (error) {
        noted(error, 'asking who is signed in');
        // the PC's own user, below
      }
      if (!name) { try { name = signedIn(); } catch (error) { noted(error, 'reading who is signed in'); name = ''; } }
      const profile = read();
      const now = clock();
      if (before === null) {
        before = profile?.lastSeen ?? now;
        if (profile) save({ ...profile, lastSeen: now, name }, 'saving the last-seen date');
      } else if (profile && name && profile.name !== name) {
        save({ ...profile, name }, 'saving the signed-in name');
      }
      // one entry per tier turned on, by the tier's name; two tiers on the same model are one entry, under the first
      const models: { id: string; name: string }[] = [];
      for (const [tier, label] of TIERS) if ((o.picker ?? control.picker)[tier] && !models.some((m) => m.id === offered[tier])) models.push({ id: offered[tier], name: label });
      if (!models.length) models.push({ id: offered.standard, name: 'Standard' });   // the control file's check keeps one on
      const defaultModel = models.some((m) => m.id === offered.default) ? offered.default : models[0].id;
      return ok({ user: { name, initials: initialsOf(name) }, lastSeen: before, models, defaultModel });
    },
  };
}

/** Startup uses the service's spend-cap message without changing the ordinary outage (#450). */
function failedSession(error: unknown) {
  const message = `${SERVICE} could not be reached`;
  if (quotaFailure(error)) return failure(error, message);
  return fail({ kind: 'unreachable', message: `${message}: ${causeOf(error)}` });
}
