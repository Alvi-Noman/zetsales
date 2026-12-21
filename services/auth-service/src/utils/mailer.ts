import { Resend } from 'resend';

let client: Resend | null | undefined;

// Lazily constructed (not at import time) so this module can be imported freely even in
// environments where RESEND_API_KEY isn't set yet (local dev without email configured) — the
// missing-key case is handled per-send, not at process startup.
function getClient(): Resend | null {
  if (client !== undefined) return client;
  const apiKey = process.env.RESEND_API_KEY?.trim();
  client = apiKey ? new Resend(apiKey) : null;
  return client;
}

const FROM = process.env.EMAIL_FROM?.trim() || 'ZetSales <noreply@zetsales.com>';

export async function sendPasswordResetCodeEmail(to: string, code: string, minutes: number): Promise<void> {
  const resend = getClient();
  if (!resend) {
    // No key configured — a real gap in production, but local development can still reset.
    console.warn(`[mailer] RESEND_API_KEY not set — password reset code for ${to}: ${code}`);
    return;
  }

  const { error } = await resend.emails.send({
    from: FROM,
    to,
    subject: `${code} is your ZetSales password reset code`,
    text: `Enter this code on ZetSales to choose a new password:\n\n${code}\n\nIt works for ${minutes} minutes. If you didn't ask for this, ignore this email. Your password stays the same.`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px; color: #0f172a;">
        <h2 style="margin: 0 0 12px; font-size: 20px; font-weight: 700;">Reset your password</h2>
        <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: #475569;">
          Enter this code on ZetSales to choose a new password. It works for ${minutes} minutes.
        </p>
        <p style="margin: 0 0 20px; font-size: 32px; font-weight: 700; letter-spacing: 8px; font-family: ui-monospace, Menlo, Consolas, monospace; color: #0f172a;">${code}</p>
        <p style="margin: 24px 0 0; font-size: 12.5px; color: #94a3b8;">
          If you didn't ask for this, you can safely ignore this email. Your password stays the same.
        </p>
      </div>
    `,
  });

  if (error) {
    throw new Error(`Failed to send password reset code email: ${error.message}`);
  }
}

export async function sendSignupCodeEmail(to: string, code: string, minutes: number): Promise<void> {
  const resend = getClient();
  if (!resend) {
    // Same as the reset link: logged so local development can still sign up.
    console.warn(`[mailer] RESEND_API_KEY not set — signup code for ${to}: ${code}`);
    return;
  }

  const { error } = await resend.emails.send({
    from: FROM,
    to,
    subject: `${code} is your ZetSales code`,
    text: `Enter this code to finish creating your ZetSales account:\n\n${code}\n\nIt works for ${minutes} minutes. If you didn't sign up for ZetSales, ignore this email.`,
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px; color: #0f172a;">
        <h2 style="margin: 0 0 12px; font-size: 20px; font-weight: 700;">Confirm your email</h2>
        <p style="margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: #475569;">
          Enter this code to finish creating your ZetSales account. It works for ${minutes} minutes.
        </p>
        <p style="margin: 0 0 20px; font-size: 32px; font-weight: 700; letter-spacing: 8px; font-family: ui-monospace, Menlo, Consolas, monospace; color: #0f172a;">${code}</p>
        <p style="margin: 24px 0 0; font-size: 12.5px; color: #94a3b8;">
          If you didn't sign up for ZetSales, you can safely ignore this email.
        </p>
      </div>
    `,
  });

  if (error) {
    throw new Error(`Failed to send signup code email: ${error.message}`);
  }
}
