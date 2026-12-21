import crypto from 'crypto';
import { env } from '@zetsales/config/validateEnv';
import { getDb } from './db.js';

// 6-digit codes emailed to prove an address is someone's: at signup, and to
// reset a forgotten password. A code works for CODE_MINUTES, once, with
// MAX_TRIES guesses; a new one can be sent every WAIT_BETWEEN_S, at most
// MAX_PER_DAY a day, so the million possible codes can't be guessed through.
// Only a keyed hash is stored, so a copy of the database can't be used either.

export type CodePurpose = 'signup' | 'reset';

export const CODE_MINUTES = 10;
export const WAIT_BETWEEN_S = 60;
const MAX_TRIES = 5;
const MAX_PER_DAY = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

interface EmailCode {
  email: string;
  codeHash: string;
  tries: number;
  createdAt: Date;
  expiresAt: Date;
  /** Codes sent since firstSentAt; the document stays until keepUntil to count them. */
  sends: number;
  firstSentAt: Date;
  keepUntil: Date;
}

const codes = (purpose: CodePurpose) => getDb().collection<EmailCode>(`${purpose}_codes`);
const hashOf = (purpose: CodePurpose, email: string, code: string) =>
  crypto.createHmac('sha256', env.JWT_SECRET).update(`${purpose}:${email}:${code}`).digest('hex');

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function ensureCodeIndexes() {
  for (const purpose of ['signup', 'reset'] as const) {
    await codes(purpose).createIndex({ email: 1 }, { unique: true });
    // Kept for a day after the first code, to count how many were sent.
    const old = await codes(purpose).indexes().catch(() => []);
    if (old.some((i) => i.name === 'expiresAt_1')) await codes(purpose).dropIndex('expiresAt_1');
    await codes(purpose).createIndex({ keepUntil: 1 }, { expireAfterSeconds: 0 });
  }
}

export type NewCode = { code: string; discard: () => Promise<unknown> } | { wait: number } | { tooMany: true };

/** Makes a new code for `email` (replacing any earlier one), or says why not yet. */
export async function issueCode(purpose: CodePurpose, email: string): Promise<NewCode> {
  const now = Date.now();
  const last = await codes(purpose).findOne({ email });
  const waited = last ? (now - last.createdAt.getTime()) / 1000 : Infinity;
  if (waited < WAIT_BETWEEN_S) return { wait: Math.ceil(WAIT_BETWEEN_S - waited) };

  const sameDay = last && last.keepUntil.getTime() > now;
  const sends = sameDay ? last.sends + 1 : 1;
  if (sends > MAX_PER_DAY) return { tooMany: true };
  const firstSentAt = sameDay ? last.firstSentAt : new Date(now);

  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  const codeHash = hashOf(purpose, email, code);
  await codes(purpose).replaceOne(
    { email },
    {
      email,
      codeHash,
      tries: 0,
      createdAt: new Date(now),
      expiresAt: new Date(now + CODE_MINUTES * 60_000),
      sends,
      firstSentAt,
      keepUntil: new Date(firstSentAt.getTime() + DAY_MS),
    },
    { upsert: true },
  );
  // When the email couldn't be sent: the code is useless, and they may ask again straight away.
  const discard = () =>
    codes(purpose).updateOne({ email, codeHash }, { $set: { expiresAt: new Date(0), createdAt: new Date(0), sends: sends - 1 } });
  return { code, discard };
}

export interface CodeProblem {
  status: number;
  message: string;
  expired?: boolean;
}

/** Uses up the code for `email`: null when it is right, otherwise why not. */
export async function claimCode(purpose: CodePurpose, email: string, code: unknown): Promise<CodeProblem | null> {
  const typed = typeof code === 'string' ? code.replace(/\D/g, '') : '';
  if (typed.length !== 6) return { status: 400, message: 'Enter the 6-digit code we emailed you' };

  const saved = await codes(purpose).findOne({ email, expiresAt: { $gt: new Date() } });
  if (!saved || saved.tries >= MAX_TRIES) return { status: 410, expired: true, message: 'This code has expired. Ask for a new one.' };

  const right = crypto.timingSafeEqual(Buffer.from(hashOf(purpose, email, typed)), Buffer.from(saved.codeHash));
  if (!right) {
    // Counted only while it is still this code, so a fresh code starts at zero.
    await codes(purpose).updateOne({ _id: saved._id, codeHash: saved.codeHash }, { $inc: { tries: 1 } });
    const left = MAX_TRIES - saved.tries - 1;
    return left > 0
      ? { status: 400, message: `That code isn’t right. ${left} ${left === 1 ? 'try' : 'tries'} left.` }
      : { status: 410, expired: true, message: 'Too many wrong codes. Ask for a new one.' };
  }
  // Ending it claims it, so two requests at once can't both use it. The
  // document stays (until keepUntil) so the day's count still holds.
  const claimed = await codes(purpose).updateOne(
    { _id: saved._id, codeHash: saved.codeHash, expiresAt: { $gt: new Date() } },
    { $set: { expiresAt: new Date(0) } },
  );
  return claimed.modifiedCount ? null : { status: 410, expired: true, message: 'This code has expired. Ask for a new one.' };
}
