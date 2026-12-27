/**
 * Whose shopping list somebody uses. A shared list stays under its owner's user id; the others
 * have a row in shopping_list_members that points to the owner.
 *
 * Every change locks the `users` row of the list's owner, and a change to who shares a list locks
 * everybody in it. Both look again after getting the lock, because somebody may have joined or
 * left while they waited: a change must never land on a list the person is no longer part of.
 */
import { asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { shoppingListItems as items, shoppingListMembers as members, users } from '../db/schema.js';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const MAX_ATTEMPTS = 5;
/** Never returned by the work itself. */
const CHANGED = Symbol('changed');

/** The id of the list's owner, inside a query. */
export const listOwnerSql = (userId: string): SQL<string> =>
  sql<string>`coalesce((select ${members.ownerId} from ${members} where ${members.userId} = ${userId}), ${userId})`;

async function ownerOf(tx: Tx, userId: string): Promise<string> {
  const [row] = await tx.select({ ownerId: members.ownerId }).from(members).where(eq(members.userId, userId));
  return row?.ownerId ?? userId;
}

/** Locks in one fixed order, so two changes can never wait for each other. */
const lockUsers = (tx: Tx, ids: readonly string[]) =>
  tx
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.id, [...new Set(ids)]))
    .orderBy(asc(users.id))
    .for('update');

async function untilUnchanged<T>(attempt: (tx: Tx) => Promise<T | typeof CHANGED>): Promise<T> {
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const result = await db.transaction(attempt);
    if (result !== CHANGED) return result as T;
  }
  throw new Error('The people on a shared list kept changing');
}

/** Runs one change to the items of the list this person uses. One at a time, so the size limit holds. */
export function changeList<T>(userId: string, work: (tx: Tx, ownerId: string) => Promise<T>): Promise<T> {
  return untilUnchanged(async (tx) => {
    const ownerId = await ownerOf(tx, userId);
    await lockUsers(tx, [ownerId]);
    return (await ownerOf(tx, userId)) === ownerId ? work(tx, ownerId) : CHANGED;
  });
}

/** The people on one list. `memberIds` leaves the owner out; the first joined first. */
export interface Group {
  ownerId: string;
  memberIds: string[];
}

export async function findGroup(tx: Tx | typeof db, userId: string): Promise<Group> {
  const rows = await tx
    .select({ userId: members.userId, ownerId: members.ownerId })
    .from(members)
    .where(eq(members.ownerId, listOwnerSql(userId)))
    .orderBy(asc(members.joinedAt), asc(members.userId));
  return { ownerId: rows[0]?.ownerId ?? userId, memberIds: rows.map((row) => row.userId) };
}

export const peopleIn = (group: Group): string[] => [group.ownerId, ...group.memberIds];

/** Runs a change to who shares the lists of these people. Gives their groups in the same order. */
export function changeGroups<T>(userIds: string[], work: (tx: Tx, groups: Group[]) => Promise<T>): Promise<T> {
  return untilUnchanged(async (tx) => {
    const find = async () => {
      const groups: Group[] = [];
      for (const id of userIds) groups.push(await findGroup(tx, id));
      return groups;
    };
    const before = await find();
    await lockUsers(tx, [...userIds, ...before.flatMap(peopleIn)]);
    const groups = await find();
    return JSON.stringify(groups) === JSON.stringify(before) ? work(tx, groups) : CHANGED;
  });
}

/**
 * Adds the items of one list to another. A product on both keeps the larger quantity, and is only
 * done when it was done on both: what one person still needs must not look bought.
 */
export async function copyItems(tx: Tx, fromId: string, toId: string): Promise<void> {
  const rows = await tx.select().from(items).where(eq(items.userId, fromId));
  if (rows.length === 0) return;
  await tx
    .insert(items)
    .values(rows.map((row) => ({ ...row, userId: toId })))
    .onConflictDoUpdate({
      target: [items.userId, items.productId],
      set: {
        quantity: sql`greatest(${items.quantity}, excluded.quantity)`,
        completedAt: sql`case when excluded.completed_at is null then null else ${items.completedAt} end`,
        updatedAt: new Date(),
      },
    });
}

/**
 * Takes somebody out of a shared list. Both sides keep every item. When the owner goes, the list
 * passes to whoever joined first. Does nothing on a list that is not shared.
 */
export async function leaveGroup(tx: Tx, group: Group, userId: string): Promise<void> {
  if (userId !== group.ownerId) {
    await copyItems(tx, group.ownerId, userId);
    await tx.delete(members).where(eq(members.userId, userId));
    return;
  }
  const [nextOwner] = group.memberIds;
  if (!nextOwner) return;
  await copyItems(tx, userId, nextOwner);
  await tx.delete(members).where(eq(members.userId, nextOwner));
  await tx.update(members).set({ ownerId: nextOwner }).where(eq(members.ownerId, userId));
}
