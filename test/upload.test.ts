import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/db/index.js', () => ({
  db: { query: { users: { findFirst: async () => ({ id: 'u1', role: 'admin', isActive: true }) } } },
}));

import { buildApp } from '../src/app.js';
import { signToken } from '../src/services/auth.js';
import { normalizeUpload, UploadRejectedError } from '../src/services/upload-file.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flip-upload-'));
let app: FastifyInstance;
let auth: string;

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="400"><rect width="200" height="400" fill="red"/><script>alert(1)</script></svg>';
const PDF = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');

function multipart(filename: string, body: Buffer, type: string) {
  const boundary = '----flip-test';
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`),
    body,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, headers: { authorization: auth, 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

const upload = (filename: string, body: Buffer, type: string) =>
  app.inject({ method: 'POST', url: '/api/v1/upload', ...multipart(filename, body, type) });

beforeAll(async () => {
  delete process.env.S3_BUCKET;
  process.env.UPLOAD_DIR = dir;
  process.env.JWT_SECRET = 'test-only-signing-secret';
  auth = `Bearer ${signToken({ id: 'u1', email: 'a@example.test', role: 'admin' })}`;
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('normalizeUpload', () => {
  it('keeps raster images and names them by content', async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#fff' } }).png().toBuffer();
    const result = await normalizeUpload(png);
    expect(result.ext).toBe('.png');
    expect(result.body).toBe(png);
  });

  it('rasterizes SVG to a PNG without the script', async () => {
    const result = await normalizeUpload(Buffer.from(SVG));
    expect(result.ext).toBe('.png');
    const meta = await sharp(result.body).metadata();
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(1080);
    expect(meta.height).toBe(2160);
    expect(result.body.includes('<script')).toBe(false);
  });

  it.each([
    ['PDF', PDF, 415],
    ['HTML', Buffer.from('<!doctype html><script>alert(1)</script>'), 415],
  ] as const)('rejects %s', async (_name, input, status) => {
    await expect(normalizeUpload(input)).rejects.toMatchObject({ status });
    await expect(normalizeUpload(input)).rejects.toBeInstanceOf(UploadRejectedError);
  });
});

describe('POST /api/v1/upload', () => {
  it('stores an SVG as a PNG whatever the client calls it', async () => {
    const res = await upload('flyer.svg', Buffer.from(SVG), 'image/svg+xml');
    expect(res.statusCode).toBe(201);
    expect(res.json().url).toMatch(/^\/uploads\/[\w]+\.png$/);
    const stored = fs.readFileSync(path.join(dir, path.basename(res.json().url)));
    expect((await sharp(stored).metadata()).format).toBe('png');
  });

  it('ignores a misleading file name', async () => {
    const jpg = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).jpeg().toBuffer();
    const res = await upload('evil.html', jpg, 'text/html');
    expect(res.statusCode).toBe(201);
    expect(res.json().url).toMatch(/\.jpg$/);
  });

  it('rejects files that are not images', async () => {
    const res = await upload('flyer.pdf', PDF, 'application/pdf');
    expect(res.statusCode).toBe(415);
    expect(res.json().error).toMatch(/PDF/);
    expect((await upload('page.png', Buffer.from('<html></html>'), 'image/png')).statusCode).toBe(415);
  });

  it('requires an admin session', async () => {
    const { payload, headers } = multipart('a.svg', Buffer.from(SVG), 'image/svg+xml');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/upload',
      payload,
      headers: { 'content-type': headers['content-type'] },
    });
    expect(res.statusCode).toBe(401);
  });
});
