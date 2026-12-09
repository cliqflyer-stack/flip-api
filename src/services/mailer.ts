import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';

export interface ResetEmail {
  to: string;
  link: string;
  ttlMinutes: number;
}

export interface Mailer {
  sendPasswordReset(email: ResetEmail): Promise<void>;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function renderPasswordReset({ link, ttlMinutes }: Pick<ResetEmail, 'link' | 'ttlMinutes'>) {
  const subject = 'Reset your Swippe password';
  const text = [
    'We got a request to reset your Swippe password.',
    '',
    `Open this link on your phone to choose a new one (valid for ${ttlMinutes} minutes):`,
    link,
    '',
    "If you didn't ask for this, you can ignore this email. Your password won't change.",
  ].join('\n');
  const html = `<p>We got a request to reset your Swippe password.</p>
<p><a href="${escapeHtml(link)}">Choose a new password</a> (valid for ${ttlMinutes} minutes).</p>
<p>If you didn't ask for this, you can ignore this email. Your password won't change.</p>`;
  return { subject, text, html };
}

/** Sends through Amazon SES. Credentials come from the standard AWS chain (instance role on EC2). */
class SesMailer implements Mailer {
  private client: SESv2Client;

  constructor(
    private from: string,
    region: string | undefined,
  ) {
    this.client = new SESv2Client(region ? { region } : {});
  }

  async sendPasswordReset(email: ResetEmail): Promise<void> {
    const { subject, text, html } = renderPasswordReset(email);
    await this.client.send(
      new SendEmailCommand({
        FromEmailAddress: this.from,
        Destination: { ToAddresses: [email.to] },
        Content: {
          Simple: {
            Subject: { Data: subject, Charset: 'UTF-8' },
            Body: { Text: { Data: text, Charset: 'UTF-8' }, Html: { Data: html, Charset: 'UTF-8' } },
          },
        },
      }),
    );
  }
}

/** Development stand-in: prints the link instead of sending. Never prints in production. */
class ConsoleMailer implements Mailer {
  async sendPasswordReset(email: ResetEmail): Promise<void> {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('MAIL_FROM is not set: password reset emails cannot be sent in production');
    }
    console.log(`[mailer] password reset link (dev only): ${email.link}`);
  }
}

let override: Mailer | undefined;

/** Tests inject a fake; pass undefined to restore the configured mailer. */
export function setMailer(mailer: Mailer | undefined): void {
  override = mailer;
}

export function getMailer(): Mailer {
  if (override) return override;
  const from = process.env.MAIL_FROM?.trim();
  return from ? new SesMailer(from, process.env.SES_REGION?.trim() || undefined) : new ConsoleMailer();
}
