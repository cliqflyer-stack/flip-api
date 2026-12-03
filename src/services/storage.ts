import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import { GetObjectCommand, HeadObjectCommand, NoSuchKey, NotFound, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * File storage for flyers and images. Uses S3 when S3_BUCKET is set, local disk otherwise.
 * Public URLs stay `/uploads/<key>` in both modes, so stored database values do not change.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const S3_PREFIX = 'uploads/';

const CONTENT_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};

// Environment is read lazily: dotenv may run after this module is imported.
const bucket = () => process.env.S3_BUCKET || '';
export const isS3Enabled = () => Boolean(bucket());
export const localUploadDir = () =>
  path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '../../uploads'));

let client: S3Client | undefined;
const s3 = () => (client ??= new S3Client({}));

/** Anything outside the allowlist (HTML, SVG, ...) is never served as a renderable type. */
export function contentTypeFor(key: string): string {
  return CONTENT_TYPES[path.extname(key).toLowerCase()] ?? 'application/octet-stream';
}

/** Returns a clean relative key, or null if it could escape the uploads area. */
export function safeKey(raw: string): string | null {
  const key = raw.replace(/^\/?uploads\//, '').replace(/^\/+/, '');
  if (!key || key.includes('\\') || key.includes('\0')) return null;
  if (key.split('/').some((part) => part === '' || part === '.' || part === '..')) return null;
  return key;
}

export async function saveFile(key: string, body: Buffer): Promise<string> {
  const clean = safeKey(key);
  if (!clean) throw new Error('Invalid file name');

  if (isS3Enabled()) {
    await s3().send(
      new PutObjectCommand({
        Bucket: bucket(),
        Key: S3_PREFIX + clean,
        Body: body,
        ContentType: contentTypeFor(clean),
      })
    );
  } else {
    const target = path.join(localUploadDir(), clean);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, body);
  }
  return `/uploads/${clean}`;
}

/** How long a signed file URL works. Clients re-request `/uploads/...` for a fresh one. */
export const SIGNED_URL_SECONDS = 60 * 60;

/**
 * A short-lived signed S3 URL for a stored file, or null when it does not exist.
 * The response type is forced from the allowlist, so S3 never serves active content.
 */
export async function signedFileUrl(key: string): Promise<string | null> {
  const clean = safeKey(key);
  if (!clean || !isS3Enabled()) return null;
  const Key = S3_PREFIX + clean;
  try {
    await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key }));
  } catch (err) {
    if (err instanceof NotFound || err instanceof NoSuchKey) return null;
    throw err;
  }
  const type = contentTypeFor(clean);
  return getSignedUrl(
    s3(),
    new GetObjectCommand({
      Bucket: bucket(),
      Key,
      ResponseContentType: type,
      ...(type === 'application/octet-stream' && { ResponseContentDisposition: 'attachment' }),
      ResponseCacheControl: `private, max-age=${SIGNED_URL_SECONDS}`,
    }),
    { expiresIn: SIGNED_URL_SECONDS },
  );
}

/** Streams a stored file, or null when it does not exist. */
export async function openFile(key: string): Promise<Readable | null> {
  const clean = safeKey(key);
  if (!clean) return null;

  if (isS3Enabled()) {
    try {
      const res = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: S3_PREFIX + clean }));
      return res.Body as Readable;
    } catch (err) {
      if (err instanceof NoSuchKey) return null;
      throw err;
    }
  }

  const target = path.join(localUploadDir(), clean);
  const stat = await fs.promises.stat(target).catch(() => null);
  return stat?.isFile() ? fs.createReadStream(target) : null;
}

/**
 * Loads an uploaded image from a `/uploads/...` URL or a bare file name,
 * also looking in the flyers/ and products/ folders.
 */
export async function readUpload(ref: string): Promise<Buffer | null> {
  const base = path.posix.basename(ref);
  for (const candidate of new Set([ref, `flyers/${base}`, `products/${base}`])) {
    const stream = await openFile(candidate);
    if (!stream) continue;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }
  return null;
}
