/**
 * Price per can and per litre or 100 g, read from sizes such as "12 × 355 mL" or "500 g".
 *
 * Flyer text comes from OCR and people, so anything that is not one clear size (a range, two
 * sizes, "2 for $5", a price that is already per kg) gives nothing: no unit price is better than
 * a wrong one.
 */
export interface UnitPrice {
  /** Price of one piece of a multipack. Null for a single item. */
  each: { cents: number; label: string } | null;
  measure: { cents: number; label: 'L' | '100 g' };
}

const SIZE = /(?:(?<![\d.,])(\d{1,3})\s*[x×]\s*)?(?<![\d.,])(\d{1,5}(?:\.\d{1,3})?)\s*(ml|l|kg|g)\b/gi;
/** The price may cover several items, or be a price per weight already. */
const NOT_ONE_ITEM = /\$|\bfor\b|\bper\b|\/\s*(?:\d|k?g\b|lb)/i;
/** "400-500 g", "400 to 500 g", "400, 500 g": the size depends on the variety. */
const RANGE_BEFORE = /\d\s*(?:ml|l|kg|g)?\s*(?:[-–—/,&+]|to|or)\s*$/i;
const MULTIPLIED_AFTER = /^\s*[x×]\s*\d/i;

export function unitPrice(
  { name, unit }: { name: string; unit: string | null },
  priceCents: number | null,
): UnitPrice | null {
  if (priceCents === null || priceCents <= 0) return null;
  const text = unit && /\d/.test(unit) ? unit : name;
  if (NOT_ONE_ITEM.test(text)) return null;

  const sizes = [...text.matchAll(SIZE)];
  const [size] = sizes;
  if (sizes.length !== 1 || !size) return null;
  if (RANGE_BEFORE.test(text.slice(0, size.index))) return null;
  if (MULTIPLIED_AFTER.test(text.slice(size.index + size[0].length))) return null;

  const count = size[1] ? Number(size[1]) : 1;
  const scale = size[3]!.toLowerCase();
  // Millilitres or grams in the whole pack.
  const total = count * Number(size[2]) * (scale === 'l' || scale === 'kg' ? 1000 : 1);
  if (!(total > 0)) return null;

  const isVolume = scale === 'l' || scale === 'ml';
  const all = `${name} ${unit ?? ''}`;
  const piece = /\bcans?\b/i.test(all) ? 'can' : /\bbottles?\b/i.test(all) ? 'bottle' : 'each';
  return {
    each: count > 1 ? { cents: Math.round(priceCents / count), label: piece } : null,
    measure: isVolume
      ? { cents: Math.round((priceCents * 1000) / total), label: 'L' }
      : { cents: Math.round((priceCents * 100) / total), label: '100 g' },
  };
}
