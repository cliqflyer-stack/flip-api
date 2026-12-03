import fs from 'fs';
import os from 'os';
import path from 'path';
import Fastify from 'fastify';
import { NotFound, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isNeonUrl } from '../src/db/driver.js';
import { fileRoutes } from '../src/routes/files.js';
import { contentTypeFor, readUpload, safeKey, saveFile, signedFileUrl } from '../src/services/storage.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flip-storage-'));

beforeAll(() => {
  delete process.env.S3_BUCKET;
  process.env.UPLOAD_DIR = dir;
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('storage', () => {
  it('rejects keys that escape the uploads area', () => {
    for (const bad of ['../.env', '/uploads/../.env', 'a/../../b', 'a\\b', '', 'a//b']) {
      expect(safeKey(bad)).toBeNull();
    }
    expect(safeKey('/uploads/flyers/a.png')).toBe('flyers/a.png');
  });

  it('never serves active content types', () => {
    expect(contentTypeFor('x.html')).toBe('application/octet-stream');
    expect(contentTypeFor('x.svg')).toBe('application/octet-stream');
    expect(contentTypeFor('x.PNG')).toBe('image/png');
  });

  it('saves a file and finds it by URL or bare name', async () => {
    const url = await saveFile('products/a.jpg', Buffer.from('hi'));
    expect(url).toBe('/uploads/products/a.jpg');
    expect((await readUpload(url))?.toString()).toBe('hi');
    expect((await readUpload('a.jpg'))?.toString()).toBe('hi');
    expect(await readUpload('missing.jpg')).toBeNull();
  });

  it('serves stored files and returns 404 otherwise', async () => {
    await saveFile('b.png', Buffer.from('png'));
    const app = Fastify();
    await app.register(fileRoutes);
    const ok = await app.inject('/uploads/b.png');
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/png');
    expect((await app.inject('/uploads/nope.png')).statusCode).toBe(404);
    expect((await app.inject('/uploads/..%2F.env')).statusCode).toBe(404);
    await app.close();
  });

  it('redirects S3 files to a short-lived signed URL', async () => {
    const env = { ...process.env };
    Object.assign(process.env, {
      S3_BUCKET: 'test-bucket',
      AWS_REGION: 'us-east-2',
      AWS_ACCESS_KEY_ID: 'test-access-key',
      AWS_SECRET_ACCESS_KEY: 'test-secret-not-real',
    });
    // HeadObject: only flyers/a.png exists. Signing itself needs no network.
    const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command: { input?: { Key?: string } }) => {
      if (command.input?.Key === 'uploads/flyers/a.png') return {};
      throw new NotFound({ message: 'not found', $metadata: {} });
    });
    try {
      const app = Fastify();
      await app.register(fileRoutes);
      const res = await app.inject('/uploads/flyers/a.png');
      expect(res.statusCode).toBe(302);
      expect(res.headers['cache-control']).toBe('private, max-age=300');
      const url = new URL(res.headers.location as string);
      expect(url.protocol).toBe('https:');
      expect(url.hostname).toBe('test-bucket.s3.us-east-2.amazonaws.com');
      expect(url.pathname).toBe('/uploads/flyers/a.png');
      expect(url.searchParams.get('X-Amz-Expires')).toBe('3600');
      expect(url.searchParams.get('response-content-type')).toBe('image/png');

      expect((await app.inject('/uploads/flyers/missing.png')).statusCode).toBe(404);
      expect((await app.inject('/uploads/..%2F.env')).statusCode).toBe(404);
      await app.close();

      // Unknown types are downloaded, never rendered.
      send.mockResolvedValue({} as never);
      const html = new URL((await signedFileUrl('x.html'))!);
      expect(html.searchParams.get('response-content-type')).toBe('application/octet-stream');
      expect(html.searchParams.get('response-content-disposition')).toBe('attachment');
    } finally {
      send.mockRestore();
      process.env = env;
    }
  });
});

describe('database driver selection', () => {
  it('uses the Neon driver only for Neon hosts', () => {
    expect(isNeonUrl('postgresql://u:p@ep-x.us-east-1.aws.neon.tech/db')).toBe(true);
    expect(isNeonUrl('postgresql://u:p@x.abc.us-east-1.rds.amazonaws.com:5432/db')).toBe(false);
  });
});
