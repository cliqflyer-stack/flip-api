import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { detectDeals, parseAiReply } from '../src/services/extraction/ai.js';
import { cropImage } from '../src/services/image-crop.js';
import { MAX_AI_TILES, planAiTiles, planTiles, prepareImage, toUploadRef } from '../src/services/extraction/image.js';
import { keepOwnDeals } from '../src/services/extraction/reader.js';
import { matchProducts } from '../src/services/extraction/matching.js';
import { dedupeLines, readFlyerText } from '../src/services/extraction/ocr.js';
import { itemsFromAiDeals, joinRaisedCents, parseFlyer } from '../src/services/extraction/parser.js';
import { parseLinePrices } from '../src/services/extraction/prices.js';
import { classifyOcrError, linesFromBlocks } from '../src/services/extraction/textract.js';
import type { OcrLine } from '../src/services/extraction/types.js';

const line = (text: string, x: number, y: number, width: number, height: number, confidence = 0.98): OcrLine => ({
  text,
  confidence,
  box: { x, y, width, height },
  words: [{ text, confidence, box: { x, y, width, height } }],
});
const parse = (lines: OcrLine[]) => parseFlyer(lines, { aspect: 1.5 });

describe('parseLinePrices', () => {
  it.each([
    ['$4.99', 4.99],
    ['4.99', 4.99],
    ['4,99 $', 4.99],
    ['99¢', 0.99],
    ['$5', 5],
    ['$1,99', 1.99],
  ])('reads %s', (text, offer) => {
    expect(parseLinePrices(text).offer).toBe(offer);
  });

  it.each(['1.89 L', '2.5 kg bag', 'Open 9.00 a.m.', '3.25% M.F.', 'Spend $50, get 10,000 points', 'Aisle 12'])(
    'does not treat "%s" as a price',
    (text) => {
      expect(parseLinePrices(text).offer).toBeUndefined();
    },
  );

  it('separates regular price, saving, multi-buy and unit', () => {
    expect(parseLinePrices('Reg. $7.99')).toMatchObject({ regular: 7.99 });
    expect(parseLinePrices('Reg. $7.99').offer).toBeUndefined();
    expect(parseLinePrices('SAVE $2')).toMatchObject({ save: 2, badge: 'SAVE $2.00' });
    expect(parseLinePrices('Save up to $5').save).toBeUndefined();
    expect(parseLinePrices('2 for $5.00')).toMatchObject({ offer: 5, multiBuy: { quantity: 2, total: 5 } });
    expect(parseLinePrices('$1.99/lb')).toMatchObject({ offer: 1.99, per: 'lb' });
    expect(parseLinePrices('$499')).toMatchObject({ offer: 499, ambiguous: true });
  });
});

describe('parseFlyer', () => {
  const grid = [
    line('WEEKLY SPECIALS', 0.1, 0.02, 0.8, 0.09),
    line('Honeycrisp Apples', 0.05, 0.2, 0.3, 0.022),
    line('3 lb bag', 0.05, 0.226, 0.15, 0.015),
    line('$4.99', 0.05, 0.25, 0.18, 0.045),
    line('Reg. $6.99', 0.05, 0.3, 0.14, 0.015),
    line('Tide Pods', 0.6, 0.2, 0.25, 0.022),
    line('$12.99', 0.6, 0.25, 0.22, 0.045),
    line('SAVE $3', 0.6, 0.3, 0.14, 0.018),
    line('Prices valid until Thursday', 0.1, 0.95, 0.6, 0.012),
  ];

  it('keeps each product with its own price and text', () => {
    const [apples, tide, ...rest] = parse(grid);
    expect(rest).toEqual([]);
    expect(apples).toMatchObject({
      name: 'Honeycrisp Apples',
      offerPrice: 4.99,
      regularPrice: 6.99,
      unit: '3 lb bag'.replace(' bag', ''),
      category: 'Produce',
      needsReview: false,
    });
    expect(tide).toMatchObject({ name: 'Tide Pods', offerPrice: 12.99, regularPrice: 15.99, badgeText: 'SAVE $3.00' });
    for (const item of [apples!, tide!]) {
      expect(item.box.x).toBeGreaterThanOrEqual(0);
      expect(item.box.x + item.box.width).toBeLessThanOrEqual(1);
      expect(item.box.y + item.box.height).toBeLessThanOrEqual(1);
    }
    expect(apples!.box.x + apples!.box.width).toBeLessThan(tide!.box.x);
  });

  it('never invents a regular price', () => {
    const [item] = parse([line('Bananas', 0.1, 0.2, 0.2, 0.025), line('$0.69', 0.1, 0.25, 0.15, 0.04)]);
    expect(item!.regularPrice).toBeNull();
  });

  it('flags what a person has to check', () => {
    const [noName] = parse([line('$3.99', 0.1, 0.2, 0.2, 0.05)]);
    expect(noName).toMatchObject({ flags: ['NO_NAME'], needsReview: true });
    const [multi] = parse([line('Yogurt cups', 0.1, 0.2, 0.2, 0.025), line('2/$5', 0.1, 0.25, 0.2, 0.05)]);
    expect(multi!.flags).toContain('MULTI_BUY');
    const [blurry] = parse([line('Bread', 0.1, 0.2, 0.2, 0.025, 0.6), line('$2.99', 0.1, 0.25, 0.2, 0.05)]);
    expect(blurry).toMatchObject({ flags: ['LOW_OCR_CONFIDENCE'], needsReview: true });
  });

  it('reports nothing when there are no prices', () => {
    expect(parse([line('Visit our new store', 0.1, 0.2, 0.5, 0.03)])).toEqual([]);
  });

  it('joins large dollars with small raised cents', () => {
    const joined = joinRaisedCents([line('4', 0.1, 0.2, 0.04, 0.06), line('99', 0.142, 0.202, 0.035, 0.028)], 1.5);
    expect(joined.map((l) => l.text)).toEqual(['$4.99']);
    const apart = [line('4', 0.1, 0.2, 0.04, 0.06), line('99', 0.6, 0.2, 0.035, 0.028)];
    expect(joinRaisedCents(apart, 1.5)).toEqual(apart);
  });
});

describe('matching', () => {
  it('uses each existing product at most once', () => {
    const items = parse([
      line('Red Apples', 0.05, 0.2, 0.2, 0.02),
      line('$2.00', 0.05, 0.23, 0.15, 0.04),
      line('Apples', 0.65, 0.2, 0.2, 0.02),
      line('$3.00', 0.65, 0.23, 0.15, 0.04),
    ]);
    const matched = matchProducts(items, [{ id: 'p1', name: 'Red Apples' }]);
    expect(matched.map((i) => i.matchedProductId)).toEqual(['p1', null]);
  });
});

describe('images', () => {
  it('only ever reads from the upload store', () => {
    expect(toUploadRef('/uploads/a.png')).toBe('/uploads/a.png');
    expect(toUploadRef('https://api.example.test/uploads/a.png')).toBe('/uploads/a.png');
    expect(toUploadRef('http://169.254.169.254/latest/meta-data')).toBeNull();
    expect(toUploadRef('file:///etc/passwd')).toBeNull();
    expect(toUploadRef('data:image/png;base64,AAAA')).toBeNull();
  });

  it('slices flyers for the AI so each row belongs to exactly one slice', () => {
    expect(planAiTiles(1000, 1100)).toHaveLength(1);
    for (const [w, h] of [[297, 1024], [1000, 6000], [1000, 200_000]] as const) {
      const tiles = planAiTiles(w, h);
      expect(tiles.length).toBeLessThanOrEqual(MAX_AI_TILES);
      expect(tiles[0]).toMatchObject({ top: 0, ownTop: 0 });
      expect(tiles.at(-1)!.top + tiles.at(-1)!.height).toBe(h);
      expect(tiles.at(-1)!.ownBottom).toBe(h);
      for (let i = 1; i < tiles.length; i++) {
        const [prev, tile] = [tiles[i - 1]!, tiles[i]!];
        expect(tile.ownTop).toBe(prev.ownBottom);
        // Neighbours overlap by at least 40% of a slice, so no product is cut in both.
        expect(prev.top + prev.height - tile.top).toBeGreaterThanOrEqual(tile.height * 0.4 - 1);
      }
    }
  });

  it('keeps a product only from the slice that owns its rows', () => {
    const tiles = planAiTiles(300, 1000);
    const deal = (y: number) => ({ n: 'x', b: '', s: '', t: '', box: { x: 0.1, y, width: 0.3, height: 0.2 } });
    // A product centred in the overlap of the first two slices, as each of them sees it.
    const centre = (tiles[0]!.ownBottom + tiles[1]!.top) / 2;
    const kept = tiles
      .slice(0, 2)
      .flatMap((tile) => keepOwnDeals([deal((centre - tile.top) / tile.height - 0.1)], tile, 1000));
    expect(kept).toHaveLength(1);
    expect(kept[0]!.box.y * 1000 + kept[0]!.box.height * 500).toBeCloseTo(centre, 3);
  });

  it('tiles long flyers with overlap and covers the whole height', () => {
    expect(planTiles(1000, 1500)).toHaveLength(1);
    const tiles = planTiles(1000, 6000);
    expect(tiles.length).toBeGreaterThan(3);
    for (let i = 1; i < tiles.length; i++) expect(tiles[i]!.top).toBeLessThan(tiles[i - 1]!.top + tiles[i - 1]!.height);
    expect(tiles.at(-1)!.top + tiles.at(-1)!.height).toBe(6000);
  });

  it('applies EXIF orientation and rejects non-images', async () => {
    const sideways = await sharp({ create: { width: 300, height: 100, channels: 3, background: '#fff' } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect(await prepareImage(sideways)).toMatchObject({ width: 100, height: 300 });
    await expect(prepareImage(Buffer.from('not an image'))).rejects.toMatchObject({ code: 'INVALID_IMAGE' });
    process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'flip-crop-'));
    const crop = await cropImage(sideways, { x: 0, y: 0, width: 1, height: 0.5 }, 't.jpg');
    expect(crop).toMatchObject({ pixelWidth: 100, pixelHeight: 150 });
  });

  it('maps tile text back onto the flyer, bills each tile and removes overlap repeats', async () => {
    const image = await prepareImage(
      await sharp({ create: { width: 200, height: 800, channels: 3, background: '#fff' } }).png().toBuffer(),
    );
    let billed = 0;
    const lines = await readFlyerText(image, async () => void billed++, async () => [line('$1.00', 0.1, 0.5, 0.2, 0.05)]);
    expect(billed).toBe(image.tiles.length);
    expect(lines).toHaveLength(image.tiles.length);
    expect(lines.every((l) => l.box.y > 0 && l.box.y < 1)).toBe(true);
    expect(dedupeLines([line('Fresh Apples', 0.1, 0.5, 0.3, 0.02), line('Fresh App', 0.1, 0.501, 0.2, 0.02)])).toHaveLength(1);
  });
});

describe('AI reader', () => {
  const reply = JSON.stringify({
    deals: [
      { n: 'Tide Pods', p: 12.99, sv: 3, box: [100, 500, 300, 900] },
      { n: 'Bananas', p: 0.69, w: 0.5, box: [400, 100, 500, 300] },
      { n: 'No price', t: '20% OFF', box: [0, 0, 80, 200] },
      { n: 'Speck', box: [0, 0, 10, 10] },
      { n: 'Inverted box', p: 1, box: [500, 500, 100, 100] },
    ],
  });

  it('keeps only usable deals and applies the same price rules', () => {
    const items = itemsFromAiDeals(parseAiReply('```json\n' + reply + '\n```'));
    expect(items.map((i) => i.name)).toEqual(['No price', 'Tide Pods', 'Bananas']);
    expect(items[0]).toMatchObject({ offerPrice: null, regularPrice: null, flags: ['AI_READ', 'NO_PRICE'], needsReview: true });
    expect(items[1]).toMatchObject({ regularPrice: 15.99, flags: ['AI_READ'], needsReview: true, box: { x: 0.5, y: 0.1, width: 0.4, height: 0.2 } });
    expect(items[2]).toMatchObject({ regularPrice: null, flags: ['AI_READ', 'PRICE_MISMATCH'] });
    expect(() => parseAiReply('not json')).toThrow('unreadable');
  });

  it('sends the key in a header and classifies failures', async () => {
    process.env.GEMINI_API_KEY = 'test-only-key';
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: reply }] } }] }))
      .mockResolvedValueOnce(new Response('quota', { status: 429 }))
      .mockResolvedValueOnce(new Response('API key not valid', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await detectDeals(Buffer.from('x'))).toHaveLength(3);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).not.toContain('test-only-key');
    expect(init.headers['x-goog-api-key']).toBe('test-only-key');
    await expect(detectDeals(Buffer.from('x'))).rejects.toMatchObject({ code: 'OCR_FAILED', retryable: true });
    await expect(detectDeals(Buffer.from('x'))).rejects.toMatchObject({ code: 'OCR_NOT_CONFIGURED' });
    vi.unstubAllGlobals();
    delete process.env.GEMINI_API_KEY;
  });
});

describe('textract adapter', () => {
  const geometry = { BoundingBox: { Left: 0.1, Top: 0.2, Width: 0.3, Height: 0.05 } };

  it('builds lines with their words', () => {
    const [result] = linesFromBlocks([
      { Id: 'l', BlockType: 'LINE', Text: '$4.99', Confidence: 99, Geometry: geometry, Relationships: [{ Type: 'CHILD', Ids: ['w'] }] },
      { Id: 'w', BlockType: 'WORD', Text: '$4.99', Confidence: 98, Geometry: geometry },
    ]);
    expect(result).toMatchObject({ text: '$4.99', confidence: 0.99, box: { x: 0.1, y: 0.2 }, words: [{ confidence: 0.98 }] });
  });

  it('retries throttling but not permission or input errors', () => {
    expect(classifyOcrError({ name: 'ThrottlingException' })).toMatchObject({ code: 'OCR_FAILED', retryable: true });
    expect(classifyOcrError({ name: 'AccessDeniedException' })).toMatchObject({ code: 'OCR_NOT_CONFIGURED', retryable: false });
    expect(classifyOcrError({ name: 'SubscriptionRequiredException' })).toMatchObject({ code: 'OCR_NOT_SUBSCRIBED', retryable: false });
    expect(classifyOcrError({ name: 'UnsupportedDocumentException' })).toMatchObject({ code: 'INVALID_IMAGE', retryable: false });
  });
});
