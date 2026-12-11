/** One thing the shopper wants, as understood from their sentence. */
export interface ShoppingItem {
  /** Short display name, e.g. "Pepsi". */
  label: string;
  /** Alternative words that identify the item, most specific first, e.g. ["coca-cola", "coke"]. */
  terms: string[];
}

export type ParseEngine = 'ai' | 'rules';

export interface ParsedRequest {
  items: ShoppingItem[];
  engine: ParseEngine;
}

/** A product that is on a current flyer, with what is needed to rank and show it. */
export interface Candidate {
  productId: string;
  name: string;
  brand: string;
  description: string;
  category: string;
  unit: string;
  imageUrl: string;
  /** Offer price when there is one, otherwise the regular price. Null when the flyer shows none. */
  priceCents: number | null;
  regularPriceCents: number | null;
  flyerId: string;
  flyerTitle: string;
  validFrom: Date | null;
  validTo: Date | null;
  merchantId: string;
  merchantName: string;
  storeName: string | null;
  city: string | null;
  cityId: string | null;
  latitude: number | null;
  longitude: number | null;
}
