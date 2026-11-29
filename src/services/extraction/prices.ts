/** Reads the price meaning of one line of flyer text. Pure functions, no AI. */

export interface LinePrices {
  offer?: number;
  regular?: number;
  save?: number;
  multiBuy?: { quantity: number; total: number };
  /** "lb", "kg", "100 g", "each" when printed next to the price. */
  per?: string;
  badge?: string;
  ambiguous?: boolean;
  /** The line with every price expression removed. */
  rest: string;
}

const AMOUNT = String.raw`\d{1,4}(?:[.,]\d{2})?`;
const num = (raw: string) => Number(raw.replace(',', '.'));

const THRESHOLD = /\b(spend|minimum|min\.|when you buy over|gift ?card|points|pts|deposit)\b/i;
const MULTI = new RegExp(String.raw`\b(\d{1,2})\s*(?:\/|for|pour)\s*\$\s*(${AMOUNT})`, 'i');
const SAVE = new RegExp(String.raw`\b(?:save|économisez)\s*(up to\s*)?\$\s*(${AMOUNT})|\b(?:save|économisez)\s*(up to\s*)?(\d{1,2})\s*¢`, 'i');
const REGULAR = new RegExp(String.raw`\b(?:reg(?:ular)?\.?|was|rég\.?)\s*(?:price)?\s*:?\s*\$?\s*(${AMOUNT})`, 'i');
const PERCENT = /\b(?:save\s*)?(\d{1,2})\s*%(?:\s*off)?/i;
const DOLLAR = new RegExp(String.raw`\$\s*(${AMOUNT})(?!\d)`);
const TRAILING_DOLLAR = /(?<![\d.,])(\d{1,4}[.,]\d{2})\s*\$/;
const CENTS = /(?<![\d.,])(\d{1,2})\s*¢/;
// A bare decimal is a price unless it is a size, a time or a percentage.
const BARE = /(?<![\d.,])(\d{1,3}\.\d{2})(?![\d.,])(?!\s*(?:m?l\b|k?g\b|lb\b|oz\b|%|[ap]\.?m\b|fl\b|cm\b|mm\b|m\b))/i;
const PER = /^\s*(?:\/|per\s+)?\s*(100\s*(?:g|ml)|lb|kg|each|ea\.?|pkg)\b/i;

export function parseLinePrices(text: string): LinePrices {
  const result: LinePrices = { rest: text };
  const take = (pattern: RegExp) => {
    const match = result.rest.match(pattern);
    if (!match || match.index === undefined) return null;
    const after = result.rest.slice(match.index + match[0].length);
    result.rest = `${result.rest.slice(0, match.index)} ${after}`.replace(/\s+/g, ' ').trim();
    return { match, after };
  };

  if (THRESHOLD.test(text)) return result;

  const multi = take(MULTI);
  if (multi) {
    result.multiBuy = { quantity: Number(multi.match[1]), total: num(multi.match[2]!) };
    result.offer = result.multiBuy.total;
    result.badge = `${result.multiBuy.quantity} FOR $${result.multiBuy.total.toFixed(2)}`;
  }

  const save = take(SAVE);
  if (save) {
    const upTo = Boolean(save.match[1] || save.match[3]);
    const amount = save.match[2] ? num(save.match[2]) : Number(save.match[4]) / 100;
    if (!upTo) result.save = amount;
    result.badge ??= `SAVE ${upTo ? 'UP TO ' : ''}$${amount.toFixed(2)}`;
  }

  const regular = take(REGULAR);
  if (regular) result.regular = num(regular.match[1]!);

  const percent = take(PERCENT);
  if (percent) result.badge ??= `${percent.match[1]}% OFF`;

  if (result.offer === undefined) {
    const cents = take(CENTS);
    const priced = cents ?? take(DOLLAR) ?? take(TRAILING_DOLLAR) ?? take(BARE);
    if (priced) {
      const value = cents ? Number(priced.match[1]) / 100 : num(priced.match[1]!);
      if (value > 0) {
        result.offer = value;
        // "$499" is usually "$4.99" with small raised cents that OCR ran together.
        result.ambiguous = !cents && value >= 100 && !/[.,]\d{2}/.test(priced.match[1]!);
        const per = priced.after.match(PER);
        if (per) {
          result.per = per[1]!.toLowerCase().replace(/^ea\.?$/, 'each');
          result.rest = result.rest.replace(per[0].trim(), '').trim();
        }
      }
    }
  }

  return result;
}
