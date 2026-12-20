/**
 * The text of Swippe's legal pages (routes/legal.ts). Plain text only: it is escaped when shown.
 * A page without sections is not published yet and answers 404, so nobody mistakes a placeholder
 * for the real terms. The words must come from the company, not from a developer.
 */
export interface LegalPage {
  title: string;
  /** Shown as "Last updated", for example "20 December 2026". */
  updated: string;
  sections: readonly { heading: string; paragraphs: readonly string[] }[];
}

export const PRIVACY_POLICY: LegalPage = { title: 'Privacy Policy', updated: '', sections: [] };

export const TERMS_OF_USE: LegalPage = { title: 'Terms of Use', updated: '', sections: [] };
