// HTTP checks run by smoke-test.sh against a live server.
import assert from 'node:assert/strict';
import sharp from 'sharp';

const base = process.argv[2];
const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;

async function call(method, path, { token, json, form } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (json) headers['content-type'] = 'application/json';
  return fetch(base + path, { method, headers, body: json ? JSON.stringify(json) : form });
}

async function expectStatus(label, status, response) {
  const res = await response;
  assert.equal(res.status, status, `${label}: expected ${status}, got ${res.status} ${await res.clone().text()}`);
  console.log(`ok - ${label}`);
  return res;
}

async function waitForServer() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Server did not become healthy within 30 seconds');
}

await waitForServer();
console.log('ok - server is healthy and reaches the database');

const category = { id: 'smoke', name: 'Smoke' };
await expectStatus('anonymous write is rejected', 401, call('POST', '/api/v1/categories', { json: category }));

const login = await expectStatus(
  'admin can log in',
  200,
  call('POST', '/api/v1/auth/login', { json: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, adminOnly: true } }),
);
const { token } = await login.json();

const shopper = await expectStatus(
  'shopper can register',
  201,
  call('POST', '/api/v1/auth/register', {
    json: { email: `shopper-${Date.now()}@example.test`, password: ADMIN_PASSWORD, name: 'Smoke Shopper' },
  }),
);
const { token: shopperToken } = await shopper.json();
await expectStatus('shopper write is rejected', 403, call('POST', '/api/v1/categories', { token: shopperToken, json: category }));

await expectStatus('admin can create', 201, call('POST', '/api/v1/categories', { token, json: category }));
const list = await (await expectStatus('public can read', 200, call('GET', '/api/v1/categories'))).json();
assert.ok(list.some((item) => item.id === category.id), 'created category is listed');

const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#0a7' } }).png().toBuffer();
const form = new FormData();
form.append('file', new Blob([png], { type: 'image/png' }), 'smoke.png');
const upload = await (await expectStatus('admin can upload', 201, call('POST', '/api/v1/upload', { token, form }))).json();
const file = await expectStatus('uploaded file is served', 200, call('GET', upload.url));
assert.equal((await file.arrayBuffer()).byteLength, png.length, 'served file matches the upload');

const crop = await (
  await expectStatus(
    'admin can crop an upload',
    200,
    call('POST', '/api/v1/upload/crop', { token, json: { imageUrl: upload.url, x: 0, y: 0, width: 0.5, height: 0.5 } }),
  )
).json();
await expectStatus('cropped image is served', 200, call('GET', crop.url));

await expectStatus('search responds', 200, call('GET', '/api/v1/search/deals?q=smoke'));
await expectStatus('admin can delete', 200, call('DELETE', `/api/v1/categories/${category.id}`, { token }));
console.log('Smoke test passed');
