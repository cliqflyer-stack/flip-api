export interface Box {
  x: number; // 0..1, relative to flyer width
  y: number; // 0..1, relative to flyer height
  width: number;
  height: number;
}

export interface OcrWord {
  text: string;
  confidence: number; // 0..1
  box: Box;
}

export interface OcrLine extends OcrWord {
  words: OcrWord[];
}

export type ItemFlag =
  | 'NO_NAME'
  | 'AMBIGUOUS_PRICE'
  | 'MULTI_BUY'
  | 'PRICE_MISMATCH'
  | 'SEVERAL_PRICES'
  | 'LOW_OCR_CONFIDENCE'
  | 'AI_READ'
  | 'NO_PRICE'
  /** Drawn by an admin in the review screen rather than read from the flyer. */
  | 'MANUAL';

export interface ExtractedItem {
  id: string;
  name: string;
  brand: string;
  description: string;
  category: string;
  unit: string;
  /** Null when the flyer prints no price for this product. */
  offerPrice: number | null;
  /** Only set when the flyer prints it (or prints the saving). Never estimated. */
  regularPrice: number | null;
  badgeText: string;
  box: Box;
  confidence: number;
  flags: ItemFlag[];
  needsReview: boolean;
  matchedProductId: string | null;
  applied: boolean;
}
