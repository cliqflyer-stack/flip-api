import { containment } from './geometry.js';
import { type PreparedImage, renderTile, type Tile } from './image.js';
import { detectText } from './textract.js';
import type { Box, OcrLine } from './types.js';

export type DetectText = (image: Buffer) => Promise<OcrLine[]>;

function toFlyer(box: Box, tile: Tile, flyerHeight: number): Box {
  return {
    x: box.x,
    y: (tile.top + box.y * tile.height) / flyerHeight,
    width: box.width,
    height: (box.height * tile.height) / flyerHeight,
  };
}

/** Lines in a tile overlap are read twice; keep the longest, most confident reading. */
export function dedupeLines(lines: OcrLine[]): OcrLine[] {
  const sorted = [...lines].sort((a, b) => b.text.length - a.text.length || b.confidence - a.confidence);
  const kept: OcrLine[] = [];
  for (const line of sorted) {
    if (!kept.some((k) => containment(k.box, line.box) > 0.6)) kept.push(line);
  }
  return kept.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
}

export async function readFlyerText(
  image: PreparedImage,
  onPageBilled: () => Promise<void>,
  detect: DetectText = detectText,
): Promise<OcrLine[]> {
  const all: OcrLine[] = [];
  for (const tile of image.tiles) {
    const lines = await detect(await renderTile(image, tile));
    await onPageBilled();
    for (const line of lines) {
      all.push({
        ...line,
        box: toFlyer(line.box, tile, image.height),
        words: line.words.map((w) => ({ ...w, box: toFlyer(w.box, tile, image.height) })),
      });
    }
  }
  return image.tiles.length > 1 ? dedupeLines(all) : all;
}
