import { OAuth2Client } from 'google-auth-library';

export interface GoogleProfile {
  sub: string;
  email: string;
  name: string | null;
  picture: string | null;
}

export class GoogleNotConfiguredError extends Error {
  constructor() {
    super('Google sign-in is not configured');
  }
}

/** Allowed OAuth client IDs (iOS, Android and web), comma-separated in GOOGLE_CLIENT_IDS. */
export function googleClientIds(): string[] {
  return (process.env.GOOGLE_CLIENT_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

const client = new OAuth2Client();

/**
 * Verifies a Google ID token (signature, expiry, issuer and audience) and returns the profile.
 * Returns null for any invalid token or an email Google has not verified.
 */
export async function verifyGoogleIdToken(idToken: string): Promise<GoogleProfile | null> {
  const audience = googleClientIds();
  if (audience.length === 0) throw new GoogleNotConfiguredError();

  try {
    const ticket = await client.verifyIdToken({ idToken, audience });
    const p = ticket.getPayload();
    if (!p?.sub || !p.email || p.email_verified !== true) return null;
    return {
      sub: p.sub,
      email: p.email.trim().toLowerCase(),
      name: p.name?.trim() || null,
      picture: p.picture ?? null,
    };
  } catch {
    return null;
  }
}
