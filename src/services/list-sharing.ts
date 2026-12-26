import { randomBytes } from 'crypto';
import { and, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  shoppingListInvites as invites,
  shoppingListItems as items,
  shoppingListMembers as members,
  users,
} from '../db/schema.js';
import { changeGroups, copyItems, findGroup, leaveGroup, peopleIn, type Group } from './list-access.js';
import { hashToken, newId } from './sessions.js';
import { MAX_LIST_ITEMS } from './shopping-list.js';

/** Everybody on one list, its owner included. */
export const MAX_LIST_PEOPLE = 6;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 32 random bytes as base64url. */
export const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export interface ListPerson {
  id: string;
  name: string;
  isYou: boolean;
}

export interface ListSharing {
  /** Empty when the list is not shared. Otherwise the owner first, then in the order they joined. */
  people: ListPerson[];
  /** Only the owner can take other people off the list. */
  isOwner: boolean;
  maxPeople: number;
}

export type InviteProblem =
  | 'invalid'
  | 'own_invite'
  | 'already_member'
  | 'already_sharing'
  | 'people_full'
  | 'too_many_items';

type Result<T> = { ok: true; value: T } | { ok: false; reason: InviteProblem };
const no = (reason: InviteProblem) => ({ ok: false as const, reason });

export async function getSharing(userId: string): Promise<ListSharing> {
  const group = await findGroup(db, userId);
  const sharing = { isOwner: group.ownerId === userId, maxPeople: MAX_LIST_PEOPLE };
  if (group.memberIds.length === 0) return { people: [], ...sharing };
  const ids = peopleIn(group);
  const rows = await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids));
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return {
    people: ids.flatMap((id) => {
      const name = names.get(id);
      return name === undefined ? [] : [{ id, name, isYou: id === userId }];
    }),
    ...sharing,
  };
}

const isFull = (group: Group) => peopleIn(group).length >= MAX_LIST_PEOPLE;

/** Makes a link that lets one person join. The token itself is only ever in the answer. */
export async function createInvite(userId: string): Promise<Result<{ token: string; expiresAt: string }>> {
  if (isFull(await findGroup(db, userId))) return no('people_full');
  const now = new Date();
  await db.delete(invites).where(and(eq(invites.inviterId, userId), lt(invites.expiresAt, now)));
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
  await db.insert(invites).values({ id: newId('inv'), inviterId: userId, tokenHash: hashToken(token), expiresAt });
  return { ok: true, value: { token, expiresAt: expiresAt.toISOString() } };
}

const usable = (tokenHash: string) =>
  and(eq(invites.tokenHash, tokenHash), isNull(invites.acceptedAt), gt(invites.expiresAt, new Date()));

/** Who sent the link, to show before anything is combined. Does not use the link up. */
export async function previewInvite(userId: string, token: string): Promise<Result<{ inviterName: string }>> {
  const [invite] = await db
    .select({ inviterId: invites.inviterId, name: users.name })
    .from(invites)
    .innerJoin(users, and(eq(users.id, invites.inviterId), eq(users.isActive, true)))
    .where(usable(hashToken(token)));
  if (!invite) return no('invalid');
  if (invite.inviterId === userId) return no('own_invite');
  const mine = await findGroup(db, userId);
  const theirs = await findGroup(db, invite.inviterId);
  if (mine.ownerId === theirs.ownerId) return no('already_member');
  if (mine.memberIds.length > 0) return no('already_sharing');
  if (isFull(theirs)) return no('people_full');
  return { ok: true, value: { inviterName: invite.name } };
}

/**
 * Combines this person's list with the one the inviter uses now. All or nothing: when it is
 * refused, both lists and the link stay as they were.
 */
export async function acceptInvite(userId: string, token: string): Promise<Result<null>> {
  const tokenHash = hashToken(token);
  const [invite] = await db
    .select({ inviterId: invites.inviterId })
    .from(invites)
    .innerJoin(users, and(eq(users.id, invites.inviterId), eq(users.isActive, true)))
    .where(eq(invites.tokenHash, tokenHash));
  if (!invite) return no('invalid');
  if (invite.inviterId === userId) return no('own_invite');

  return changeGroups([invite.inviterId, userId], async (tx, [theirs, mine]) => {
    // Also what a repeated request finds when the first answer got lost.
    if (theirs!.ownerId === mine!.ownerId) return { ok: true, value: null };
    if (mine!.memberIds.length > 0) return no('already_sharing');
    // Everybody using this link waits for the same lock, so only the first one still finds it here.
    const [open] = await tx.select({ id: invites.id }).from(invites).where(usable(tokenHash));
    if (!open) return no('invalid');
    if (isFull(theirs!)) return no('people_full');

    const { ownerId } = theirs!;
    const [combined] = await tx
      .select({ size: sql<number>`count(distinct ${items.productId})::int` })
      .from(items)
      .where(inArray(items.userId, [ownerId, userId]));
    if (combined!.size > MAX_LIST_ITEMS) return no('too_many_items');

    await copyItems(tx, userId, ownerId);
    await tx.delete(items).where(eq(items.userId, userId));
    // The clock, not the transaction's start, so the order people joined in is the real one.
    await tx.insert(members).values({ userId, ownerId, joinedAt: new Date() });
    await tx.update(invites).set({ acceptedAt: new Date() }).where(eq(invites.id, open.id));
    return { ok: true, value: null };
  });
}

/** Safe to repeat. The person keeps a copy of the list. */
export const leaveList = (userId: string): Promise<void> =>
  changeGroups([userId], (tx, [group]) => leaveGroup(tx, group!, userId));

/** Takes somebody off a list. False unless the list is this owner's and the person is on it. */
export const removePerson = (ownerId: string, personId: string): Promise<boolean> =>
  changeGroups([ownerId], async (tx, [group]) => {
    if (group!.ownerId !== ownerId || !group!.memberIds.includes(personId)) return false;
    await leaveGroup(tx, group!, personId);
    return true;
  });
