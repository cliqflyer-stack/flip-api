/**
 * Shared deal links. `GET /p/:id` is the page a "Share Deal" link opens in a browser; the two
 * /.well-known files let iOS and Android hand the same link to the installed app instead.
 */
import { FastifyInstance, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { products } from '../db/schema.js';
import { SHARE_PAGE_RATE_LIMIT } from '../services/rate-limits.js';

const APP_ID = 'com.cliq.flip';
const APP_SCHEME = 'swippe';
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const FINGERPRINT_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
/** Stores are in Canada; end dates are shown on the Toronto calendar. */
const DATE_FORMAT = new Intl.DateTimeFormat('en-CA', {
  month: 'long',
  day: 'numeric',
  timeZone: 'America/Toronto',
});

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Uploaded images are stored as paths on this API; chat previews need the full address. */
function absoluteImage(imageUrl: string): string | null {
  if (/^https?:\/\//i.test(imageUrl)) return imageUrl;
  if (!imageUrl.startsWith('/')) return null;
  const base = process.env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, '');
  return base ? `${base}${imageUrl}` : imageUrl;
}

function page(title: string, body: string, head = ''): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>${head}
<style>body{font-family:system-ui,sans-serif;background:#f7f5ee;color:#123d38;margin:0;display:grid;place-items:center;min-height:100vh;text-align:center;padding:24px;box-sizing:border-box}
main{max-width:360px;width:100%}img{max-width:100%;max-height:280px;object-fit:contain;background:#fff;border-radius:16px}
h1{font-size:22px;margin:16px 0 4px}p{margin:6px 0;color:#596e64}.price{font-size:28px;font-weight:800;color:#075e50}
s{font-size:16px;color:#8a9a90;font-weight:400;margin-left:8px}
a{display:inline-block;margin-top:16px;background:#075e50;color:#fff;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:600}</style>
</head><body><main>${body}</main></body></html>`;
}

function send(reply: FastifyReply, status: number, html: string) {
  return (
    reply
      .status(status)
      .header('content-type', 'text/html; charset=utf-8')
      // No scripts at all: the page only shows the deal and one link.
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: http:")
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', status === 200 ? 'public, max-age=300' : 'no-store')
      .send(html)
  );
}

const notFoundPage = () =>
  page('Deal not found', '<h1>Deal not found</h1><p>This link does not point to a deal we have.</p>');

const money = (value: string) => `$${Number(value).toFixed(2)}`;

export async function shareRoutes(fastify: FastifyInstance) {
  fastify.get<{ Params: { id: string } }>(
    '/p/:id',
    { config: { rateLimit: SHARE_PAGE_RATE_LIMIT } },
    async (req, reply) => {
      const { id } = req.params;
      if (!ID_RE.test(id)) return send(reply, 404, notFoundPage());

      const product = await db.query.products.findFirst({
        where: eq(products.id, id),
        with: { flyer: { with: { merchant: true } } },
      });
      const flyer = product?.flyer;
      const now = new Date();
      // Same rule as search: drafts, archived and not-yet-started flyers are not public.
      if (!product || !flyer || flyer.status !== 'published' || (flyer.validFrom && flyer.validFrom > now)) {
        return send(reply, 404, notFoundPage());
      }
      if (flyer.validTo && flyer.validTo <= now) {
        return send(reply, 410, page('This deal has ended', '<h1>This deal has ended</h1><p>Open Swippe to see this week’s flyers.</p>'));
      }

      const store = flyer.merchant?.name ?? flyer.title;
      const price = product.offerPrice !== null ? money(product.offerPrice) : 'See in store';
      const wasPrice =
        product.offerPrice !== null && product.regularPrice !== null && Number(product.regularPrice) > Number(product.offerPrice)
          ? money(product.regularPrice)
          : null;
      const ends = flyer.validTo ? `Ends ${DATE_FORMAT.format(flyer.validTo)}` : '';
      const image = absoluteImage(product.imageUrl);
      const summary = `${price} at ${store}`;
      const appLink = `${APP_SCHEME}://flyer/${encodeURIComponent(flyer.id)}?product=${encodeURIComponent(product.id)}`;

      const head = `
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(product.name)}">
<meta property="og:description" content="${escapeHtml(summary)}">${
        image?.startsWith('http') ? `\n<meta property="og:image" content="${escapeHtml(image)}">` : ''
      }`;
      const body = `${image ? `<img src="${escapeHtml(image)}" alt="${escapeHtml(product.name)}">` : ''}
<h1>${escapeHtml(product.name)}</h1>
<p>${escapeHtml(store)}</p>
<p class="price">${escapeHtml(price)}${wasPrice ? `<s>${escapeHtml(wasPrice)}</s>` : ''}</p>
${ends ? `<p>${escapeHtml(ends)}</p>` : ''}
<a href="${escapeHtml(appLink)}">Open in Swippe</a>
<p><small>The button works when the Swippe app is installed on this device.</small></p>`;

      return send(reply, 200, page(product.name, body, head));
    },
  );

  // Read on each request so the values can be added without a code change. Public identifiers.
  fastify.get('/.well-known/apple-app-site-association', async (_req, reply) => {
    const teamId = process.env.APPLE_TEAM_ID?.trim() ?? '';
    if (!TEAM_ID_RE.test(teamId)) return reply.status(404).send({ error: 'Not configured' });
    const appId = `${teamId}.${APP_ID}`;
    return reply.send({
      applinks: {
        apps: [],
        // `components` is read by iOS 13+, `appID`/`paths` by older versions.
        details: [{ appIDs: [appId], components: [{ '/': '/p/*' }], appID: appId, paths: ['/p/*'] }],
      },
    });
  });

  fastify.get('/.well-known/assetlinks.json', async (_req, reply) => {
    // Comma separated: Play's signing key and the upload key usually both belong here.
    const fingerprints = (process.env.ANDROID_CERT_SHA256 ?? '')
      .split(',')
      .map((value) => value.trim().toUpperCase())
      .filter((value) => FINGERPRINT_RE.test(value));
    if (fingerprints.length === 0) return reply.status(404).send({ error: 'Not configured' });
    return reply.send([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: { namespace: 'android_app', package_name: APP_ID, sha256_cert_fingerprints: fingerprints },
      },
    ]);
  });
}
