import { containment, union } from './geometry.js';
import { type LinePrices, parseLinePrices } from './prices.js';
import type { AiDeal } from './ai.js';
import type { Box, ExtractedItem, ItemFlag, OcrLine, OcrWord } from './types.js';

/** Bump when parsing rules change. */
export const PARSER_VERSION = 1;

const MAX_ITEMS = 300;
// Distances are in flyer-width units, so they behave the same on short and very long flyers.
const MAX_JOIN_GAP = 0.06;
const MAX_ANCHOR_DISTANCE = 0.3;
const REVIEW_BELOW = 0.85;

const NOISE = /\b(valid|effective|in effect|see (?:store|in)|while (?:supplies|quantities)|rain ?checks?|terms|conditions|prices? (?:may|in effect)|limit \d|not exactly|may vary|plus (?:tax|deposit))\b|www\.|\.(?:ca|com)\b|\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*day\b/i;
const BADGE_ONLY = /^(?:hot (?:deal|buy|price)|new|sale|deal|special|super (?:deal|saver)|price drop|club price|member price)!?$/i;
const SIZE = /\b\d+(?:[.,]\d+)?\s*(?:x\s*\d+(?:[.,]\d+)?\s*)?(?:ml|l|g|kg|lb|oz|pk|pack|ct|count|rolls?|sheets?|capsules|tablets|pacs|loads)\b\.?(?:\s*(?:-|to)\s*\d+(?:[.,]\d+)?\s*(?:ml|l|g|kg|lb|oz))?/i;

const CATEGORIES: [string, RegExp][] = [
  ['Beverages', /\b(juice|cola|pop|soda|water|coffee|tea|drinks?|pepsi|coca|coke|red bull|gatorade|nespresso)\b/i],
  ['Snacks', /\b(chips|cookies?|crackers?|candy|chocolate|popcorn|pretzels|snacks?|doritos|oreo|lay'?s)\b/i],
  ['Dairy', /\b(milk|cheese|yogou?rt|butter|cream|eggs?)\b/i],
  ['Meat & Seafood', /\b(beef|chicken|pork|bacon|sausages?|steak|salmon|shrimp|fish|turkey|ham)\b/i],
  ['Produce', /\b(apples?|bananas?|berries|strawberr\w+|blueberr\w+|grapes|oranges?|tomato(?:es)?|potato(?:es)?|onions?|lettuce|peppers?|avocados?|carrots?|cucumbers?|mango\w*)\b/i],
  ['Bakery', /\b(bread|bagels?|buns?|muffins?|croissants?|cake|pie|tortillas?)\b/i],
  ['Household', /\b(detergent|tide|tissue|towels?|cleaner|dish|laundry|garbage|bags|batter(?:y|ies)|bulbs?)\b/i],
  ['Health & Beauty', /\b(shampoo|toothpaste|colgate|soap|lotion|deodorant|vitamins?|razors?|makeup|cosmetics|diapers?)\b/i],
  ['Hardware', /\b(drill|saw|paint|tools?|hammer|ladder|hose|mower)\b/i],
];

interface Line extends LinePrices {
  text: string;
  confidence: number;
  box: Box; // y and height already scaled to width units
}

const gap = (a: Box, b: Box) => {
  const dx = Math.max(0, Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width));
  const dy = Math.max(0, Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height));
  // Neighbouring products usually sit side by side, so sideways distance costs more.
  return Math.hypot(dx * 1.6, dy);
};
const centerDistance = (a: Box, b: Box) =>
  Math.hypot((a.x + a.width / 2 - b.x - b.width / 2) * 1.6, a.y + a.height / 2 - b.y - b.height / 2);

/** Joins a large "4" and a small raised "99" into one "$4.99" line. */
export function joinRaisedCents(lines: OcrLine[], aspect: number): OcrLine[] {
  const words = lines.flatMap((line, li) => (line.words.length ? line.words : [line]).map((word, wi) => ({ word, li, wi })));
  const used = new Set<string>();
  const joined: OcrLine[] = [];
  for (const dollars of words) {
    if (!/^\$?\d{1,2}$/.test(dollars.word.text)) continue;
    const big = dollars.word.box;
    const cents = words.find(({ word, li, wi }) => {
      if (!/^\d{2}$/.test(word.text) || used.has(`${li}:${wi}`)) return false;
      const small = word.box;
      const height = big.height * aspect;
      const sideways = small.x - (big.x + big.width);
      return (
        small.height < big.height * 0.75 &&
        sideways > -height * 0.25 &&
        sideways < height * 0.5 &&
        small.y > big.y - big.height * 0.25 &&
        small.y < big.y + big.height * 0.35
      );
    });
    if (!cents) continue;
    used.add(`${dollars.li}:${dollars.wi}`).add(`${cents.li}:${cents.wi}`);
    const part: OcrWord = {
      text: `$${dollars.word.text.replace('$', '')}.${cents.word.text}`,
      confidence: Math.min(dollars.word.confidence, cents.word.confidence),
      box: union([big, cents.word.box]),
    };
    joined.push({ ...part, words: [part] });
  }
  if (!joined.length) return lines;

  const remaining = lines.flatMap((line, li) => {
    const all = line.words.length ? line.words : [line];
    const kept = all.filter((_, wi) => !used.has(`${li}:${wi}`));
    if (kept.length === all.length) return [line];
    if (!kept.length) return [];
    return [{ ...line, text: kept.map((w) => w.text).join(' '), box: union(kept.map((w) => w.box)), words: kept }];
  });
  return [...remaining, ...joined];
}

interface Cluster {
  anchor: Line;
  others: Line[];
}

/** Prices printed against each other belong to one product: the largest is the offer. */
function buildClusters(priced: Line[]): Cluster[] {
  const clusters: Cluster[] = [];
  for (const line of [...priced].sort((a, b) => b.box.height - a.box.height)) {
    const near = clusters.find(
      (c) => gap(c.anchor.box, line.box) < Math.min(c.anchor.box.height, line.box.height) * 0.8,
    );
    if (near) near.others.push(line);
    else clusters.push({ anchor: line, others: [] });
  }
  return clusters;
}

/** Grows each cluster outwards, always taking the closest unclaimed line first. */
function attachText(clusters: Cluster[], lines: Line[]): void {
  const pending = new Set(lines);
  while (pending.size) {
    let best: { line: Line; cluster: Cluster; distance: number } | undefined;
    for (const line of pending) {
      for (const cluster of clusters) {
        if (centerDistance(cluster.anchor.box, line.box) > MAX_ANCHOR_DISTANCE) continue;
        const nearest = Math.min(...[cluster.anchor, ...cluster.others].map((m) => gap(m.box, line.box)));
        if (nearest > MAX_JOIN_GAP) continue;
        // Ties between neighbouring products go to the closer price.
        const distance = nearest + centerDistance(cluster.anchor.box, line.box) * 0.1;
        if (!best || distance < best.distance) best = { line, cluster, distance };
      }
    }
    if (!best) return;
    best.cluster.others.push(best.line);
    pending.delete(best.line);
  }
}

const round = (value: number, places = 4) => Number(value.toFixed(places));

const categoryFor = (words: string) => CATEGORIES.find(([, pattern]) => pattern.test(words))?.[0] ?? 'General';

function describe(cluster: Cluster, knownBrands: string[]) {
  const members = [cluster.anchor, ...cluster.others];
  const textual = members
    .map((line) => ({ line, text: line.rest.replace(/^[\s\-–•*.,:|]+|[\s\-–•*,:|]+$/g, '') }))
    .filter(({ text }) => /\p{L}{2}/u.test(text) && !BADGE_ONLY.test(text) && !/^(?:\/?\s*(?:ea|each|lb|kg)\.?)$/i.test(text));

  const size = textual.map(({ text }) => text.match(SIZE)?.[0]).find(Boolean) ?? '';
  const named = textual
    .map((t) => ({ ...t, name: t.text.replace(SIZE, '').replace(/^[\s,\-–]+|[\s,\-–]+$/g, '') }))
    .filter((t) => /\p{L}{2}/u.test(t.name));
  // Product names are the largest text near the price; read them top to bottom.
  const headline = [...named]
    .sort((a, b) => b.line.box.height - a.line.box.height)
    .filter((t, _, all) => t.line.box.height >= all[0]!.line.box.height * 0.7)
    .slice(0, 2)
    .sort((a, b) => a.line.box.y - b.line.box.y);
  const name = headline.map((t) => t.name).join(' ').slice(0, 120);
  const description = textual
    .filter((t) => !headline.some((h) => h.line === t.line))
    .sort((a, b) => a.line.box.y - b.line.box.y)
    .map((t) => t.text)
    .join(' · ');

  const allText = textual.map((t) => t.text).join(' ');
  return {
    name,
    nameConfidence: headline.length ? Math.min(...headline.map((h) => h.line.confidence)) : 0,
    description: [description, description.includes(size) ? '' : size].filter(Boolean).join(' · ').slice(0, 300),
    size,
    brand: knownBrands.find((b) => b && allText.toLowerCase().includes(b.toLowerCase())) ?? '',
    category: categoryFor(`${name} ${description}`),
  };
}

/**
 * Turns OCR lines into product deals, anchored on printed prices.
 * @param aspect flyer height / width
 */
export function parseFlyer(
  ocr: OcrLine[],
  { aspect, knownBrands = [] }: { aspect: number; knownBrands?: string[] },
): ExtractedItem[] {
  const lines: Line[] = joinRaisedCents(ocr, aspect)
    .map((l) => ({
      ...parseLinePrices(l.text),
      text: l.text,
      confidence: l.confidence,
      box: { x: l.box.x, y: l.box.y * aspect, width: l.box.width, height: l.box.height * aspect },
    }))
    .filter((l) => l.confidence > 0.4 && !NOISE.test(l.text));

  const clusters = buildClusters(lines.filter((l) => l.offer !== undefined));
  // Oversized banner text ("WEEKLY SPECIALS") is a heading, not part of a product.
  const tallestPrice = Math.max(0, ...clusters.map((c) => c.anchor.box.height));
  attachText(
    clusters,
    lines.filter((l) => l.offer === undefined && l.box.height <= tallestPrice * 1.5),
  );

  const items = clusters.map((cluster) => {
    const { anchor, others } = cluster;
    const members = [anchor, ...others];
    const flags: ItemFlag[] = [];
    const offerPrice = anchor.offer!;

    const secondary = others.filter((l) => l.offer !== undefined && l.per !== '100 g' && l.per !== '100 ml' && l.per !== 'kg');
    const higher = secondary.map((l) => l.offer!).filter((v) => v > offerPrice);
    const save = members.map((l) => l.save).find((v) => v !== undefined);
    let regularPrice = members.map((l) => l.regular).find((v) => v !== undefined) ?? null;
    if (regularPrice === null && higher.length === 1) regularPrice = higher[0]!;
    else if (secondary.length) flags.push('SEVERAL_PRICES');
    if (regularPrice === null && save !== undefined && !anchor.multiBuy) regularPrice = round(offerPrice + save, 2);
    if (regularPrice !== null && regularPrice <= offerPrice && !anchor.multiBuy) {
      flags.push('PRICE_MISMATCH');
      regularPrice = null;
    }

    const text = describe(cluster, knownBrands);
    if (!text.name) flags.push('NO_NAME');
    if (anchor.ambiguous) flags.push('AMBIGUOUS_PRICE');
    const multiBuy = members.find((l) => l.multiBuy)?.multiBuy;
    if (multiBuy) flags.push('MULTI_BUY');

    const confidence = round(Math.min(anchor.confidence, text.name ? text.nameConfidence : anchor.confidence) * (flags.length ? 0.7 : 1), 3);
    if (confidence < REVIEW_BELOW && !flags.length) flags.push('LOW_OCR_CONFIDENCE');

    // The product photo has no text, so the hotspot is padded around the words.
    const tight = union(members.map((m) => m.box));
    const x = Math.max(0, tight.x - 0.02);
    const y = Math.max(0, tight.y - Math.min(0.08, tight.height * 0.6));
    const box: Box = {
      x,
      y,
      width: Math.min(1, tight.x + tight.width + 0.02) - x,
      height: Math.min(aspect, tight.y + tight.height + 0.015) - y,
    };

    return {
      name: text.name || `Deal at $${offerPrice.toFixed(2)}`,
      brand: text.brand,
      description: text.description,
      category: text.category,
      unit: multiBuy ? `${multiBuy.quantity} for` : (anchor.per ?? (text.size || 'each')),
      offerPrice: round(offerPrice, 2),
      regularPrice,
      badgeText: members.map((l) => l.badge).find(Boolean) ?? '',
      box: { x: round(box.x), y: round(box.y / aspect), width: round(box.width), height: round(box.height / aspect) },
      confidence,
      flags,
      needsReview: flags.length > 0,
      matchedProductId: null,
      applied: false,
    };
  });

  return items
    .filter((item, i) => item.offerPrice < 10_000 && !items.slice(0, i).some((o) => containment(o.box, item.box) > 0.9 && o.offerPrice === item.offerPrice))
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
    .slice(0, MAX_ITEMS)
    .map((item, i) => ({ id: `i${i + 1}`, ...item }));
}

/**
 * Same price rules for deals an AI read. A model can misread, so these wait for review
 * unless automatic apply has been switched on.
 */
export function itemsFromAiDeals(deals: AiDeal[], { autoApply = false } = {}): ExtractedItem[] {
  return [...deals]
    .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
    .slice(0, MAX_ITEMS)
    .map((deal, i) => {
      const flags: ItemFlag[] = autoApply ? [] : ['AI_READ'];
      const offer = deal.p ?? null;
      // A regular price alone is not an offer; with no offer price both stay empty.
      let regularPrice = offer === null ? null : (deal.w ?? (deal.sv !== undefined && !deal.q ? round(offer + deal.sv, 2) : null));
      if (offer === null) flags.push('NO_PRICE');
      if (offer !== null && regularPrice !== null && regularPrice <= offer && !deal.q) {
        flags.push('PRICE_MISMATCH');
        regularPrice = null;
      }
      if (deal.q) flags.push('MULTI_BUY');
      const { x, y, width, height } = deal.box;
      return {
        id: `i${i + 1}`,
        name: deal.n.slice(0, 120),
        brand: deal.b,
        description: deal.s,
        category: categoryFor(`${deal.n} ${deal.s}`),
        unit: deal.q ? `${deal.q} for` : deal.s.slice(0, 40) || 'each',
        offerPrice: offer === null ? null : round(offer, 2),
        regularPrice,
        badgeText: deal.t || (deal.q && offer !== null ? `${deal.q} FOR $${offer.toFixed(2)}` : ''),
        box: { x: round(x), y: round(y), width: round(Math.min(width, 1 - x)), height: round(Math.min(height, 1 - y)) },
        confidence: 0.8,
        flags,
        needsReview: flags.length > 0,
        matchedProductId: null,
        applied: false,
      };
    });
}
