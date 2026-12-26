/**
 * Shared links. `GET /p/:id` is the page a "Share Deal" link opens in a browser and `GET /f/:id`
 * the one for a whole flyer. `GET /l/:token` is an invitation to a shared shopping list. The two /.well-known files let iOS and Android hand the same links to
 * the installed app instead.
 */
import { FastifyInstance, FastifyReply } from 'fastify';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { flyers, products } from '../db/schema.js';
import { INVITE_TOKEN_RE } from '../services/list-sharing.js';
import { escapeHtml } from '../services/html.js';
import { SHARE_PAGE_RATE_LIMIT } from '../services/rate-limits.js';

const APP_ID = 'com.theswippe.app';
const APP_SCHEME = 'swippe';
const SHARED_PATHS = ['/p/*', '/f/*', '/l/*'];
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const FINGERPRINT_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
/** Stores are in Canada; end dates are shown on the Toronto calendar. */
const DATE_FORMAT = new Intl.DateTimeFormat('en-CA', {
  month: 'long',
  day: 'numeric',
  timeZone: 'America/Toronto',
});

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

function send(reply: FastifyReply, status: number, html: string, cacheControl = 'public, max-age=300') {
  return (
    reply
      .status(status)
      .header('content-type', 'text/html; charset=utf-8')
      // No scripts at all: the page only shows the deal or flyer and one link.
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' https: http:")
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', status === 200 ? cacheControl : 'no-store')
      .send(html)
  );
}

const notFoundPage = () =>
  page('Deal not found', '<h1>Deal not found</h1><p>This link does not point to a deal we have.</p>');

const flyerNotFoundPage = () =>
  page('Flyer not found', '<h1>Flyer not found</h1><p>This link does not point to a flyer we have.</p>');

/** Same rule as search: drafts, archived and not-yet-started flyers are not public. */
const isPublic = (flyer: { status: string; validFrom: Date | null }, now: Date) =>
  flyer.status === 'published' && !(flyer.validFrom && flyer.validFrom > now);

const endsText = (validTo: Date | null) => (validTo ? `Ends ${DATE_FORMAT.format(validTo)}` : '');

/** What chat apps show for the link. They need the image's full address. */
const previewTags = (title: string, description: string, image: string | null) => `
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">${
  image?.startsWith('http') ? `\n<meta property="og:image" content="${escapeHtml(image)}">` : ''
}`;

const openInApp = (appLink: string) => `<a href="${escapeHtml(appLink)}">Open in Swippe</a>
<p><small>The button works when the Swippe app is installed on this device.</small></p>`;

/**
 * The page behind an invitation to a shared list. It is the same for every link: it does not look
 * the invitation up, so it names nobody, and chat apps that open the link do not use it up.
 */
const INVITE_TITLE = 'Shop from one list together';
const invitePage = (token: string) =>
  page(
    INVITE_TITLE,
    `<h1>${INVITE_TITLE}</h1>
<p>Somebody invited you to combine your shopping lists in Swippe.</p>
${openInApp(`${APP_SCHEME}://list-invite/${token}`)}`,
    previewTags(INVITE_TITLE, 'Open the link to join the shopping list in Swippe.', null),
  );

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
      if (!product || !flyer || !isPublic(flyer, now)) {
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
      const ends = endsText(flyer.validTo);
      const image = absoluteImage(product.imageUrl);
      const summary = `${price} at ${store}`;
      const appLink = `${APP_SCHEME}://flyer/${encodeURIComponent(flyer.id)}?product=${encodeURIComponent(product.id)}`;

      const body = `${image ? `<img src="${escapeHtml(image)}" alt="${escapeHtml(product.name)}">` : ''}
<h1>${escapeHtml(product.name)}</h1>
<p>${escapeHtml(store)}</p>
<p class="price">${escapeHtml(price)}${wasPrice ? `<s>${escapeHtml(wasPrice)}</s>` : ''}</p>
${ends ? `<p>${escapeHtml(ends)}</p>` : ''}
${openInApp(appLink)}`;

      return send(reply, 200, page(product.name, body, previewTags(product.name, summary, image)));
    },
  );

  fastify.get<{ Params: { id: string } }>(
    '/f/:id',
    { config: { rateLimit: SHARE_PAGE_RATE_LIMIT } },
    async (req, reply) => {
      const { id } = req.params;
      if (!ID_RE.test(id)) return send(reply, 404, flyerNotFoundPage());

      const flyer = await db.query.flyers.findFirst({ where: eq(flyers.id, id), with: { merchant: true } });
      const now = new Date();
      if (!flyer || !isPublic(flyer, now)) return send(reply, 404, flyerNotFoundPage());
      if (flyer.validTo && flyer.validTo <= now) {
        return send(reply, 410, page('This flyer has ended', '<h1>This flyer has ended</h1><p>Open Swippe to see this week’s flyers.</p>'));
      }

      const title = flyer.merchant ? `${flyer.merchant.name} flyer` : flyer.title;
      const ends = endsText(flyer.validTo);
      const image = absoluteImage(flyer.flyerImageUrl);
      const body = `${image ? `<img src="${escapeHtml(image)}" alt="${escapeHtml(title)}">` : ''}
<h1>${escapeHtml(title)}</h1>
${ends ? `<p>${escapeHtml(ends)}</p>` : ''}
${openInApp(`${APP_SCHEME}://flyer/${encodeURIComponent(flyer.id)}`)}`;

      return send(reply, 200, page(title, body, previewTags(title, ends || 'See the deals in Swippe', image)));
    },
  );

  fastify.get<{ Params: { token: string } }>(
    '/l/:token',
    { config: { rateLimit: SHARE_PAGE_RATE_LIMIT } },
    async (req, reply) => {
      const { token } = req.params;
      // The address is the invitation, so it must not end up in caches, search engines or referrers.
      reply.header('x-robots-tag', 'noindex, nofollow').header('referrer-policy', 'no-referrer');
      if (!INVITE_TOKEN_RE.test(token)) {
        return send(
          reply,
          404,
          page('Invitation not found', '<h1>Invitation not found</h1><p>Ask for a new link to the shopping list.</p>'),
        );
      }
      return send(reply, 200, invitePage(token), 'no-store');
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
        details: [{ appIDs: [appId], components: SHARED_PATHS.map((path) => ({ '/': path })), appID: appId, paths: SHARED_PATHS }],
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
