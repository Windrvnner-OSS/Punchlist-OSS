import type { ConversationEvent, KeptMessage } from '../ports/conversations';
import { compareLines } from './journalOrder';

export type ConversationVersion = {
  event: ConversationEvent;
  order: number;
  message: KeptMessage;
  replaces?: ConversationEvent;
};

export const conversationEventKey = ({ id, digest }: ConversationEvent) => JSON.stringify([id, digest]);

export function validConversationOrder(order: number): boolean {
  return Number.isSafeInteger(order) && order >= 0;
}

export function nextConversationOrder(events: Iterable<Pick<ConversationVersion, 'order'>>, reserved = 0): number {
  let floor = reserved;
  for (const { order } of events) {
    if (validConversationOrder(order)) floor = Math.max(floor, order);
  }
  if (floor === Number.MAX_SAFE_INTEGER) throw new Error('Conversation counter exhausted');
  return floor + 1;
}

export function compareConversationVersions(left: ConversationVersion, right: ConversationVersion): number {
  return compareLines(
    { order: validConversationOrder(left.order) ? left.order : -Infinity, at: left.message.at, pc: left.event.id },
    { order: validConversationOrder(right.order) ? right.order : -Infinity, at: right.message.at, pc: right.event.id },
  ) || (left.event.digest < right.event.digest ? -1 : left.event.digest > right.event.digest ? 1 : 0);
}

function replacementLinks(versions: Map<string, ConversationVersion>) {
  const links = new Map<ConversationVersion, ConversationVersion>();
  for (const version of versions.values()) {
    if (!version.replaces || !validConversationOrder(version.order)) continue;
    const target = versions.get(conversationEventKey(version.replaces));
    if (target && target.message.id === version.message.id && target.message.role === version.message.role) {
      links.set(version, target);
    }
  }
  return links;
}

/** Each edit has at most one predecessor. Walk each path once and ignore every edge in a cycle. */
function cyclicEdits(links: Map<ConversationVersion, ConversationVersion>): Set<ConversationVersion> {
  const done = new Set<ConversationVersion>();
  const cyclic = new Set<ConversationVersion>();
  for (const start of links.keys()) {
    const path = new Set<ConversationVersion>();
    let next: ConversationVersion | undefined = start;
    while (next && !done.has(next) && !path.has(next)) {
      path.add(next);
      next = links.get(next);
    }
    if (next && path.has(next)) {
      let member = next;
      do {
        cyclic.add(member);
        member = links.get(member)!;
      } while (member !== next);
    }
    for (const version of path) done.add(version);
  }
  return cyclic;
}

export function projectConversation(input: ConversationVersion[]) {
  const versions = new Map(input.map((version) => [conversationEventKey(version.event), version]));
  const links = replacementLinks(versions);
  const cyclic = cyclicEdits(links);
  const superseded = new Map<ConversationVersion, ConversationVersion[]>();
  const incomplete = [...versions.values()].some(({ replaces, order }) =>
    replaces && validConversationOrder(order) && !versions.has(conversationEventKey(replaces)));
  const visible: ConversationVersion[] = [];
  const ordered = [...versions.values()].sort(compareConversationVersions);
  for (const version of ordered) {
    const target = links.get(version);
    if (!target || cyclic.has(version)) continue;
    const edits = superseded.get(target) ?? [];
    edits.push(version);
    superseded.set(target, edits);
  }
  for (const version of ordered) {
    if (!superseded.has(version)) visible.push(version);
  }
  return { visible, superseded, incomplete };
}
