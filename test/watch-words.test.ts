import { describe, expect, it } from 'vitest';
import { hasWords, inPriceRange, sameWords, wordsOf } from '../src/services/watch-words/match.js';

const finds = (word: string, name: string, brand = '') => hasWords({ name, brand }, wordsOf(word));

describe('watched words', () => {
  it.each([
    ['ham', 'Maple Leaf Black Forest Ham'],
    ['eggs', 'Large Brown Egg'],
    ['egg', 'Large Brown Eggs'],
    ['berry', 'Mixed Berries'],
    ['berries', 'Goji Berry'],
    ['potatoes', 'Russet Potato'],
    ['potato', 'Red Potatoes'],
    ['cookies', 'Oatmeal Cookie'],
    ['cheeses', 'Swiss Cheese Wedge'],
    ['knife', 'Set of Knives'],
    ['glasses', 'Drinking Glass'],
    ['paper towels', 'Bounty Paper Towel, 6 rolls'],
    ['towels paper', 'Paper Towels'],
    ['jalapeno', 'Jalapeño Peppers'],
    ['café', 'Cafe Latte'],
    ['lays', "Lay's Classic"],
    ["lay's", 'Lays Classic'],
    ['childrens', 'Children’s Advil'],
    ['M&M', "M&M's Peanut"],
    ["m&m's", 'M&Ms Milk Chocolate'],
    ['coca cola', 'Coca-Cola Zero'],
    ['2% milk', '2% Milk'],
    ['vitamin c', 'Vitamin C 1000 mg'],
    ['mac and cheese', 'Mac & Cheese Dinner'],
    ['box of tea', 'Tea Gift Box'],
  ])('%s finds %s', (word, name) => expect(finds(word, name)).toBe(true));

  it.each([
    ['ham', 'Claw Hammer'],
    ['ham', 'Clean & Fresh Shampoo'],
    ['egg', 'Interior Eggshell Paint'],
    ['tea', 'Striploin Steak'],
    ['tap', 'Packing Tapes'],
    ['pin', 'Pine Cleaner'],
    ['paper towels', 'Paper Plates'],
    ['vitamin c', 'Vitamin D'],
    ['2% milk', '1% Milk'],
  ])('%s does not find %s', (word, name) => expect(finds(word, name)).toBe(false));

  it('looks at the brand and the name together', () => {
    expect(finds('philips toothbrush', 'Electric Toothbrush', 'Philips')).toBe(true);
  });

  it.each(['', '  ', '%', '&', 'the', 'of and', '牛奶'])('has nothing to look for in "%s"', (word) =>
    expect(wordsOf(word)).toEqual([]),
  );

  it('knows when two words are the same watch', () => {
    const same = (a: string, b: string) => sameWords(wordsOf(a), wordsOf(b));
    expect(same('Eggs', 'egg')).toBe(true);
    expect(same('cookies', 'Cookie')).toBe(true);
    expect(same('Chocolate milk', 'milk, chocolate')).toBe(true);
    expect(same('milk', 'chocolate milk')).toBe(false);
  });

  it('includes both ends of a price range, and leaves out missing prices once there is one', () => {
    const range = (minCents: number | null, maxCents: number | null) => ({ minCents, maxCents });
    expect([199, 200, 500, 501].map((c) => inPriceRange(c, range(200, 500)))).toEqual([false, true, true, false]);
    expect(inPriceRange(1, range(null, 500))).toBe(true);
    expect(inPriceRange(9999, range(200, null))).toBe(true);
    expect(inPriceRange(null, range(null, null))).toBe(true);
    expect(inPriceRange(null, range(null, 500))).toBe(false);
    expect(inPriceRange(null, range(0, null))).toBe(false);
  });
});
