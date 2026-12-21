import type { Request, Response } from 'express';
import { getDb } from '../utils/db.js';
import logger from '../utils/logger.js';
import { sendSignupCodeEmail } from '../utils/mailer.js';
import { CODE_MINUTES, EMAIL_PATTERN, issueCode, WAIT_BETWEEN_S } from '../utils/emailCodes.js';

// Signup proves the email is the user's (same as ZetSite's signup): a 6-digit
// code is emailed, and the account is only made once it is typed back.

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

  const issued = await issueCode('signup', email);
  if ('wait' in issued) {
    res.status(429).json({ success: false, message: `Wait ${issued.wait} seconds before asking for another code.`, resendIn: issued.wait });
    return;
  }
  if ('tooMany' in issued) {
    res.status(429).json({ success: false, message: 'Too many codes for this email today. Try again tomorrow.' });
    return;
  }
  try {
    await sendSignupCodeEmail(email, issued.code, CODE_MINUTES);
  } catch (error) {
    await issued.discard();
    logger.error(`Could not send a signup code: ${(error as Error).message}`);
    res.status(502).json({ success: false, message: 'We couldn’t send the code. Check the email and try again.' });
    return;
  }
  res.json({ success: true, resendIn: WAIT_BETWEEN_S, expiresInMinutes: CODE_MINUTES });
}
