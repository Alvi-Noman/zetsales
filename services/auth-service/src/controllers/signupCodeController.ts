import type { Request, Response } from 'express';
import crypto from 'crypto';
import { env } from '@zetsales/config/validateEnv';
import { getDb } from '../utils/db.js';
import logger from '../utils/logger.js';
import { sendSignupCodeEmail } from '../utils/mailer.js';

// Signup proves the email is the user's (same as ZetSite's signup): a 6-digit code is emailed, and
// the store is only made once it is typed back. Only a keyed hash of the code
// is stored, so a copy of the database can't be used to guess it offline.

const CODE_MINUTES = 10;
const WAIT_BETWEEN_S = 60;
const MAX_TRIES = 5;

interface SignupCode {
  email: string;
  codeHash: string;
  tries: number;
  createdAt: Date;
  expiresAt: Date;
}

const codes = () => getDb().collection<SignupCode>('signup_codes');
const hashOf = (email: string, code: string) => crypto.createHmac('sha256', env.JWT_SECRET).update(`${email}:${code}`).digest('hex');
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function sendSignupCode(req: Request, res: Response) {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    res.status(400).json({ success: false, message: 'Enter a valid email' });
    return;
  }
  if (await getDb().collection('users').findOne({ email }, { projection: { _id: 1 } })) {
    res.status(400).json({ success: false, message: 'Email is already registered' });
    return;
  }

  // Keeps someone else from filling an inbox with codes.
  const last = await codes().findOne({ email });
  const waited = last ? (Date.now() - last.createdAt.getTime()) / 1000 : Infinity;
  if (waited < WAIT_BETWEEN_S) {
    const wait = Math.ceil(WAIT_BETWEEN_S - waited);
    res.status(429).json({ success: false, message: `Wait ${wait} seconds before asking for another code.`, resendIn: wait });
    return;
  }

  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  const now = new Date();
  const doc: SignupCode = { email, codeHash: hashOf(email, code), tries: 0, createdAt: now, expiresAt: new Date(now.getTime() + CODE_MINUTES * 60_000) };
  // A new code replaces the old one.
  await codes().replaceOne({ email }, doc, { upsert: true });
  try {
    await sendSignupCodeEmail(email, code, CODE_MINUTES);
  } catch (error) {
    // Nothing arrived, so let them ask again straight away.
    await codes().deleteOne({ email, codeHash: doc.codeHash });
    logger.error(`Could not send a signup code: ${(error as Error).message}`);
    res.status(502).json({ success: false, message: 'We couldn’t send the code. Check the email and try again.' });
    return;
  }
  res.json({ success: true, resendIn: WAIT_BETWEEN_S, expiresInMinutes: CODE_MINUTES });
}

/**
 * Uses up the code for `email`. Returns null when it is right, or why not.
 * A right code works once; a wrong one counts against MAX_TRIES.
 */
export async function claimSignupCode(email: string, code: unknown): Promise<{ status: number; message: string; expired?: boolean } | null> {
  const typed = typeof code === 'string' ? code.replace(/\D/g, '') : '';
  if (typed.length !== 6) return { status: 400, message: 'Enter the 6-digit code we emailed you' };

  const saved = await codes().findOne({ email, expiresAt: { $gt: new Date() } });
  if (!saved || saved.tries >= MAX_TRIES) {
    return { status: 410, expired: true, message: 'This code has expired. Ask for a new one.' };
  }
  const right = crypto.timingSafeEqual(Buffer.from(hashOf(email, typed)), Buffer.from(saved.codeHash));
  if (!right) {
    // Counted only while it is still this code, so a fresh code starts at zero.
    await codes().updateOne({ _id: saved._id, codeHash: saved.codeHash }, { $inc: { tries: 1 } });
    const left = MAX_TRIES - saved.tries - 1;
    return left > 0
      ? { status: 400, message: `That code isn’t right. ${left} ${left === 1 ? 'try' : 'tries'} left.` }
      : { status: 410, expired: true, message: 'Too many wrong codes. Ask for a new one.' };
  }
  // Deleting claims it, so two requests at once can't both use it.
  const claimed = await codes().deleteOne({ _id: saved._id, codeHash: saved.codeHash });
  return claimed.deletedCount ? null : { status: 410, expired: true, message: 'This code has expired. Ask for a new one.' };
}
