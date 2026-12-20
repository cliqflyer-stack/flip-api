/**
 * Public pages the app and the app stores link to: the privacy policy, the terms, and how to
 * delete an account without having the app (required by Google Play).
 */
import { FastifyInstance, FastifyReply } from 'fastify';
import { LegalPage, PRIVACY_POLICY, TERMS_OF_USE } from '../content/legal.js';
import { escapeHtml } from '../services/html.js';
import { SHARE_PAGE_RATE_LIMIT } from '../services/rate-limits.js';

const EMAIL_RE = /^[^\s@<>"'?&]+@[^\s@<>"'?&]+\.[^\s@<>"'?&]+$/;

/** Read on each request so it can be set without a code change. */
function supportEmail(): string | null {
  const email = process.env.SUPPORT_EMAIL?.trim() ?? '';
  return EMAIL_RE.test(email) ? email : null;
}

function send(reply: FastifyReply, status: number, title: string, body: string) {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} - Swippe</title>
<style>body{font-family:system-ui,sans-serif;background:#f7f5ee;color:#123d38;margin:0;padding:24px;line-height:1.6}
main{max-width:680px;margin:0 auto}h1{font-size:28px;line-height:1.2}h2{font-size:19px;margin-top:32px}p,li{color:#596e64}
a{color:#075e50;font-weight:600}</style>
</head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
  return (
    reply
      .status(status)
      .header('content-type', 'text/html; charset=utf-8')
      // Words and links only.
      .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'")
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', status === 200 ? 'public, max-age=300' : 'no-store')
      .send(html)
  );
}

export function sendLegalPage(reply: FastifyReply, page: LegalPage) {
  if (page.sections.length === 0) {
    return send(reply, 404, page.title, '<p>This page is not published yet. Please check back soon.</p>');
  }
  const updated = page.updated ? `<p><small>Last updated: ${escapeHtml(page.updated)}</small></p>` : '';
  const sections = page.sections
    .map(
      ({ heading, paragraphs }) =>
        `<h2>${escapeHtml(heading)}</h2>${paragraphs.map((text) => `<p>${escapeHtml(text)}</p>`).join('')}`,
    )
    .join('');
  return send(reply, 200, page.title, updated + sections);
}

export async function legalRoutes(fastify: FastifyInstance) {
  const limited = { config: { rateLimit: SHARE_PAGE_RATE_LIMIT } };

  fastify.get('/privacy', limited, async (_req, reply) => sendLegalPage(reply, PRIVACY_POLICY));
  fastify.get('/terms', limited, async (_req, reply) => sendLegalPage(reply, TERMS_OF_USE));

  fastify.get('/delete-account', limited, async (_req, reply) => {
    const email = supportEmail();
    const byEmail = email
      ? `<h2>Without the app</h2>
<p>Email <a href="mailto:${escapeHtml(email)}?subject=Delete%20my%20Swippe%20account">${escapeHtml(email)}</a> from the address you use for Swippe and ask us to delete your account.</p>`
      : '';
    return send(
      reply,
      200,
      'Delete your Swippe account',
      `<h2>In the app</h2>
<ol><li>Open Swippe and sign in.</li><li>Tap Account, then Delete my account.</li><li>Confirm with your password or your Google account.</li></ol>
<p>Your account is deleted right away. This can't be undone.</p>
${byEmail}
<h2>What is deleted</h2>
<p>Your name, email address and sign-in details, your saved city, shopping list, watch list, price alerts and SwippeAI search history.</p>`,
    );
  });
}
