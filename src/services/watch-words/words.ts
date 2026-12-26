/** The words a signed-in shopper watches. */
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { users, watchWords } from '../../db/schema.js';
import { newId } from '../sessions.js';
import type { WordSettings } from './deals.js';
import { sameWords, wordsOf } from './match.js';

export const MAX_WORDS = 30;

type Row = typeof watchWords.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface WatchWord extends WordSettings {
  id: string;
  addedAt: string;
}

/** A word kept on the phone of someone without an account. */
export interface GuestWord extends WordSettings {
  id: string;
  addedAt: string;
}

export type WordRefusal = 'no_words' | 'already_watched' | 'words_full' | 'not_found' | 'bad_range';
export type WordResult = { ok: true; word: WatchWord } | { ok: false; reason: WordRefusal };

const toWord = (row: Row): WatchWord => ({
  id: row.id,
  word: row.word,
  minCents: row.minCents,
  maxCents: row.maxCents,
  favoritesOnly: row.favoritesOnly,
  sort: row.sort,
  addedAt: row.createdAt.toISOString(),
});

const keyOf = (word: string) => wordsOf(word).sort().join(' ');
const isTaken = (rows: readonly { word: string }[], word: string) =>
  rows.some((row) => sameWords(wordsOf(row.word), wordsOf(word)));

/** All of the shopper's words. Changes wait for each other, so that limits and duplicates hold. */
async function lockWords(tx: Tx, userId: string): Promise<Row[]> {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
  return tx.select().from(watchWords).where(eq(watchWords.userId, userId)).limit(MAX_WORDS);
}

export async function getWords(userId: string): Promise<WatchWord[]> {
  const rows = await db
    .select()
    .from(watchWords)
    .where(eq(watchWords.userId, userId))
    .orderBy(desc(watchWords.createdAt), desc(watchWords.id))
    .limit(MAX_WORDS);
  return rows.map(toWord);
}

export async function addWord(userId: string, settings: WordSettings): Promise<WordResult> {
  if (wordsOf(settings.word).length === 0) return { ok: false, reason: 'no_words' };
  return db.transaction(async (tx) => {
    const rows = await lockWords(tx, userId);
    if (isTaken(rows, settings.word)) return { ok: false, reason: 'already_watched' };
    if (rows.length >= MAX_WORDS) return { ok: false, reason: 'words_full' };
    const [row] = await tx
      .insert(watchWords)
      .values({ ...settings, id: newId('word'), userId, wordKey: keyOf(settings.word) })
      .returning();
    return { ok: true, word: toWord(row!) };
  });
}

export async function updateWord(userId: string, id: string, change: Partial<WordSettings>): Promise<WordResult> {
  if (change.word !== undefined && wordsOf(change.word).length === 0) return { ok: false, reason: 'no_words' };
  return db.transaction(async (tx) => {
    const rows = await lockWords(tx, userId);
    const current = rows.find((row) => row.id === id);
    if (!current) return { ok: false, reason: 'not_found' };
    const next = { ...current, ...change };
    if (next.minCents !== null && next.maxCents !== null && next.minCents > next.maxCents) {
      return { ok: false, reason: 'bad_range' };
    }
    if (isTaken(rows.filter((row) => row !== current), next.word)) return { ok: false, reason: 'already_watched' };
    const [row] = await tx
      .update(watchWords)
      .set({ ...change, wordKey: keyOf(next.word), updatedAt: new Date() })
      .where(and(eq(watchWords.id, id), eq(watchWords.userId, userId)))
      .returning();
    return { ok: true, word: toWord(row!) };
  });
}

export async function removeWord(userId: string, id: string): Promise<void> {
  await db.delete(watchWords).where(and(eq(watchWords.id, id), eq(watchWords.userId, userId)));
}

/**
 * Adds the words kept on a phone to the account. Safe to repeat: a word that is already watched
 * keeps the account's settings. `skipped` holds the ids of those that no longer fit.
 */
export async function mergeWords(userId: string, guest: GuestWord[]): Promise<{ skipped: string[] }> {
  return db.transaction(async (tx) => {
    const watched: { word: string }[] = await lockWords(tx, userId);
    const skipped: string[] = [];
    const added: (typeof watchWords.$inferInsert)[] = [];
    const now = Date.now();
    for (const { id, addedAt, ...settings } of guest) {
      if (wordsOf(settings.word).length === 0 || isTaken(watched, settings.word)) continue;
      if (watched.length >= MAX_WORDS) {
        skipped.push(id);
        continue;
      }
      watched.push(settings);
      added.push({
        ...settings,
        id: newId('word'),
        userId,
        wordKey: keyOf(settings.word),
        // A phone whose clock runs ahead must not stay on top of the list.
        createdAt: new Date(Math.min(Date.parse(addedAt), now)),
      });
    }
    if (added.length > 0) await tx.insert(watchWords).values(added);
    return { skipped };
  });
}
