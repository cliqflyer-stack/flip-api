import type { ExtractedItem } from './types.js';

const MIN_SIMILARITY = 0.6;

const tokens = (text: string) => new Set(text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean));

export function similarity(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  const common = [...ta].filter((t) => tb.has(t)).length;
  return (2 * common) / (ta.size + tb.size);
}

/** Links detections to the flyer's existing products, using each product at most once. */
export function matchProducts(items: ExtractedItem[], products: { id: string; name: string }[]): ExtractedItem[] {
  const pairs = items
    .flatMap((item) => products.map((p) => ({ item: item.id, product: p.id, score: similarity(item.name, p.name) })))
    .filter((p) => p.score >= MIN_SIMILARITY)
    .sort((a, b) => b.score - a.score);
  const byItem = new Map<string, string>();
  const used = new Set<string>();
  for (const pair of pairs) {
    if (byItem.has(pair.item) || used.has(pair.product)) continue;
    byItem.set(pair.item, pair.product);
    used.add(pair.product);
  }
  return items.map((item) => ({ ...item, matchedProductId: byItem.get(item.id) ?? null }));
}
