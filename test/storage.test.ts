import fs from 'fs';
import os from 'os';
import path from 'path';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isNeonUrl } from '../src/db/driver.js';
import { fileRoutes } from '../src/routes/files.js';
import { contentTypeFor, readUpload, safeKey, saveFile } from '../src/services/storage.js';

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
});

describe('database driver selection', () => {
  it('uses the Neon driver only for Neon hosts', () => {
    expect(isNeonUrl('postgresql://u:p@ep-x.us-east-1.aws.neon.tech/db')).toBe(true);
    expect(isNeonUrl('postgresql://u:p@x.abc.us-east-1.rds.amazonaws.com:5432/db')).toBe(false);
  });
});
