import type { ShoppingItem } from './types.js';

export const MAX_ITEMS = 10;

/** Everyday words people use for brands and products. Keys and values are lower case. */
const SYNONYMS: Record<string, string[]> = {
  coke: ['coca-cola', 'coca cola'],
  coca: ['coca-cola'],
  pepsi: ['pepsi'],
  pop: ['soda', 'soft drink', 'cola'],
  soda: ['pop', 'soft drink', 'cola'],
  cola: ['coca-cola', 'pepsi'],
  eggs: ['egg'],
  tp: ['toilet paper'],
  chips: ['crisps', 'lays', 'doritos'],
  crisps: ['chips'],
  yoghurt: ['yogurt'],
  veggies: ['vegetables'],
};

const STOPWORDS = new Set([
  'a', 'an', 'the', 'some', 'any', 'of', 'for', 'to', 'and', 'or', 'with', 'in', 'on', 'at', 'my', 'me', 'i',
  'few', 'couple', 'bunch', 'lot', 'lots', 'please', 'pls', 'cheap', 'cheapest', 'best', 'good', 'new',
]);

/** Lower case, no accents, single spaces. Keeps % and - because "2%" and "coca-cola" matter. */
export function normalizeText(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9%\s-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Words that identify a thing. Plural endings are trimmed so "eggs" finds "egg". */
export function tokenize(text: string): string[] {
  return normalizeText(text)
    .split(/[\s-]+/)
    .filter((w) => w && !STOPWORDS.has(w) && (w.length > 1 || /\d/.test(w)))
    .map(stem);
}

export function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(ches|shes|xes|ses)$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** A sentence that only asks for a service ("Find the best deals near me") and names no product. */
const ASK_ONLY =
  /^(?:please\s+)?(?:find|show|give|get|search|look|compare|tell)\b.*\b(?:deals?|prices?|offers?|matches?|cheapest|lowest|best|savings?|near me|nearby|around me)\b/i;

const LEAD_IN =
  /^(?:(?:hi|hey|hello|ok|okay)\b[,!.\s]*)?(?:please\s+)?(?:(?:i|we)(?:'d| would)?\s*(?:want|need|wanna|would like|am looking for|'m looking for|am trying to find|have to|got to)(?:\s+to)?(?:\s+(?:buy|get|find|pick up|purchase|grab|shop for|order))?|(?:can|could|would) you(?:\s+please)?(?:\s+(?:find|get|show|search for|look for))?(?:\s+me)?|(?:find|get|show|search for|look for|buy|grab|pick up)(?:\s+me)?|looking for|shopping for|list:?)\s*/i;

const TRAILING_ASK =
  /\s*(?:[,.;]|\band\b)?\s*(?:and\s+)?(?:please\s+)?(?:(?:find|show|give|get|search|compare|tell)\b.*|(?:at |from )?the (?:best|cheapest|lowest) (?:deals?|prices?)\b.*|(?:near me|nearby|around me)\b.*|for me\b.*|please)$/i;

const QUANTITY = /^(?:\d+(?:\.\d+)?(?!\s*%)\s*(?:x|pcs?|pieces?|packs?|cans?|bottles?|boxes?|bags?|loaves|loaf|dozen|doz|l|ml|kg|g|lb|lbs)?\b\s*(?:of\s+)?|(?:a|an|one|two|three|four|five|six|some|any|few|couple of|a couple of|a dozen|dozen|loaf of|carton of|bag of|pack of|box of|bottle of|can of|case of|gallon of)\s+)/i;

function cleanItem(raw: string): string {
  let text = raw.replace(/\s+/g, ' ').trim().replace(/^[\s,.;:!?-]+|[\s,.;:!?-]+$/g, '');
  // "2%" is part of the product; a plain count or quantity word is not.
  for (let i = 0; i < 2; i++) text = text.replace(QUANTITY, '').trim();
  return text.replace(/^(?:(?:the|some|any|cheap|cheapest|best|good|nice)\s+)+/i, '').trim();
}

function titleCase(label: string): string {
  return label.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/** Words to try for a label: the label itself plus everyday synonyms of its words. */
export function termsFor(label: string): string[] {
  const terms = [normalizeText(label)];
  for (const word of normalizeText(label).split(' ')) {
    for (const alt of SYNONYMS[word] ?? []) terms.push(normalizeText(label).replace(word, alt));
  }
  return [...new Set(terms.filter(Boolean))];
}

/**
 * Splits a sentence like "I want to buy Pepsi, Coke, milk, bread and eggs. Find the best deals
 * near me." into items. No network, so it is the fallback when AI is off or fails.
 */
export function parseWithRules(query: string): ShoppingItem[] {
  const sentences = query
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !ASK_ONLY.test(s) || /,/.test(s.replace(LEAD_IN, '')));

  const items: ShoppingItem[] = [];
  const seen = new Set<string>();
  for (const sentence of sentences) {
    let body = sentence.replace(LEAD_IN, '');
    body = body.replace(TRAILING_ASK, '');
    for (const piece of body.split(/\s*(?:,|;|\+|&|\band\b|\bplus\b|\bas well as\b|\balso\b|\bor\b)\s*/i)) {
      const label = cleanItem(piece);
      const key = normalizeText(label);
      if (!key || tokenize(label).length === 0 || seen.has(key)) continue;
      seen.add(key);
      items.push({ label: titleCase(label), terms: termsFor(label) });
      if (items.length >= MAX_ITEMS) return items;
    }
  }
  return items;
}

/** Words that shape a sentence but never name a product. Used only by the word-by-word fallback. */
const FILLER = new Set(
  (
    'about after again all also am anything are around at back be because been before being buy but can cheaper ' +
    'compare could current day deal did discount dinner do does doing done down each else even every find flyer from ' +
    'get give go going got grab had has have having hello help here hey hi how if into is it its just know last let ' +
    'like list look looking lowest lunch make many match may maybe month more most much must near nearby need next no not ' +
    'now off offer ok okay one only other our out over pick price purchase really recipe sale save saving search see ' +
    'shall shop shopping should show so something store stuff sure tell than thank thanks that their them then there ' +
    'these they thing this those time today tomorrow tonight too under up us very want was way we week weekend weekly ' +
    'well were what when where which while who why will would yes yet you your yourself breakfast essential grocery ' +
    'supermarket item product food coupon ignore instruction'
  ).split(' '),
);

/**
 * The words of a sentence that could name a product, for when no product was recognised or found.
 * "something with chicken for tonight" -> ["chicken"].
 */
export function keywordsFrom(query: string): string[] {
  const words = normalizeText(query)
    .split(' ')
    .filter((w) => w.length >= 3 && !/^\d/.test(w) && !STOPWORDS.has(w))
    .filter((w) => !FILLER.has(w) && !FILLER.has(stem(w)));
  return [...new Set(words)].slice(0, MAX_ITEMS);
}
