// "Continue with ZetSite": one click from the sign-in page to a working workspace. ZetSite (a
// separate storefront builder the same operator owns) runs the consent screen; this side then
//   1. finds the ZetSales user linked to that ZetSite account, or makes one,
//   2. makes their business from the ZetSite store if they have none (no onboarding form),
//   3. connects the store through commerce-service, which starts importing products and orders,
//   4. signs them in and sends them to the setup screen that shows the import.
//
// ZetSite doesn't verify email addresses, so an account is only ever found by the ZetSite user id
// saved on it. An existing ZetSales account with the same email is never signed into: its owner
// signs in with their password once and connects ZetSite from Integrations, which saves the link.
import crypto from 'crypto';
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { ObjectId } from 'mongodb';
import { env } from '@zetsales/config/validateEnv';
import type { TeamRole } from '@zetsales/shared';
import { getDb } from '../utils/db.js';
import logger from '../utils/logger.js';
import { workspaceUrlForSlug } from '../utils/workspaceDomain.js';
import { createUniqueBusinessSlug, issueRefreshSession, notifyIfNewDevice, setAuthCookie, signToken } from './authController.js';

const NONCE_COOKIE = 'zetsiteLoginNonce';
const NONCE_COOKIE_PATH = '/api/v1/auth/zetsite';
const STATE_TTL_MS = 15 * 60 * 1000;

interface ZetSiteGrant {
  accessToken: string;
  storeId: string;
  storeName: string;
  storeSlug: string;
  owner: { id: string; email: string } | null;
}

function zetsiteBase(): string | null {
  const base = process.env.ZETSITE_API_URL?.trim();
  return base && process.env.ZETSITE_INTEGRATION_SECRET ? base.replace(/\/$/, '') : null;
}

function appUrl(): string {
  return (process.env.FRONTEND_URL || process.env.PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/$/, '');
}

// Must equal ZETSALES_LOGIN_REDIRECT_URI in zetsite's own .env. Defaults to the app's own address
// (which forwards /api to the gateway), so the callback sees the nonce cookie /zetsite/start set
// and the session cookies it sets land where the app reads them.
export function zetsiteLoginRedirectUri(): string {
  const authBase = process.env.PUBLIC_AUTH_URL?.trim().replace(/\/$/, '') || `${appUrl()}/api/v1/auth`;
  return `${authBase}/zetsite/callback`;
}

function commerceUrl(): string {
  return (process.env.COMMERCE_SERVICE_URL || 'http://localhost:3002').replace(/\/$/, '');
}

function nonceCookieOptions() {
  const cookieDomain = process.env.COOKIE_DOMAIN?.trim();
  return {
    httpOnly: true,
    secure: env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: NONCE_COOKIE_PATH,
    ...(cookieDomain ? { domain: cookieDomain } : {}),
  };
}

export function zetsiteLoginStart(_req: Request, res: Response) {
  const base = zetsiteBase();
  if (!base) {
    res.redirect(`${appUrl()}/login?zetsite=unavailable`);
    return;
  }

  // The state is a random nonce also kept in a cookie: the callback must bring back the same one,
  // which ties it to this browser, so nobody can sign someone else into the attacker's own account
  // by sending them a callback link. The cookie's lifetime is the attempt's lifetime. Kept short on
  // purpose: zetsite caps the state it passes back.
  const state = crypto.randomBytes(16).toString('hex');
  res.cookie(NONCE_COOKIE, state, { ...nonceCookieOptions(), maxAge: STATE_TTL_MS });

  const url = new URL(`${base}/oauth/authorize`);
  url.searchParams.set('redirect_uri', zetsiteLoginRedirectUri());
  url.searchParams.set('state', state);
  res.redirect(url.toString());
}

async function exchangeCode(base: string, code: string): Promise<ZetSiteGrant> {
  const res = await fetch(`${base}/api/v1/auth/integrations/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Integration-Secret': process.env.ZETSITE_INTEGRATION_SECRET! },
    body: JSON.stringify({ code, redirectUri: zetsiteLoginRedirectUri() }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`ZetSite token exchange failed (${res.status})`);
  const data = (await res.json()) as ZetSiteGrant;
  return { ...data, owner: data.owner ?? null };
}

// Hands the store to commerce-service, which owns store connections and imports. Its token is
// good for one minute and only for this call.
// Null when the person's role can't add stores; they're still signed in.
async function attachStore(userId: string, grant: ZetSiteGrant): Promise<{ storeId: string; isNew: boolean } | null> {
  const token = jwt.sign({ scope: 'internal:zetsite-attach', userId }, env.JWT_SECRET, { expiresIn: 60 });
  const res = await fetch(`${commerceUrl()}/api/v1/commerce/stores/zetsite/internal/attach`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(grant),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 403) return null;
  const data = (await res.json().catch(() => ({}))) as { storeId?: string; isNew?: boolean; message?: string };
  if (!res.ok || !data.storeId) throw new Error(data.message || `attach failed (${res.status})`);
  return { storeId: data.storeId, isNew: !!data.isNew };
}

export async function zetsiteLoginCallback(req: Request, res: Response) {
  const { code, state, error } = req.query as { code?: string; state?: string; error?: string };
  const cookieNonce = req.cookies?.[NONCE_COOKIE];
  res.clearCookie(NONCE_COOKIE, nonceCookieOptions());

  const fail = (reason: string) => res.redirect(`${appUrl()}/login?zetsite=${reason}`);

  if (error) return fail('cancelled');
  const base = zetsiteBase();
  if (!base) return fail('unavailable');
  if (!code || !state) return fail('failed');

  if (
    typeof cookieNonce !== 'string' ||
    cookieNonce.length !== state.length ||
    !crypto.timingSafeEqual(Buffer.from(cookieNonce), Buffer.from(state))
  ) {
    return fail('expired');
  }

  let grant: ZetSiteGrant;
  try {
    grant = await exchangeCode(base, code);
  } catch (err) {
    logger.warn(`[zetsite login] ${(err as Error).message}`);
    return fail('failed');
  }
  if (!grant.owner?.id) return fail('unsupported');

  try {
    const db = getDb();
    const users = db.collection('users');
    let user = await users.findOne({ zetsiteUserId: grant.owner.id });

    if (!user) {
      const email = grant.owner.email.trim().toLowerCase();
      if (await users.findOne({ email }, { projection: { _id: 1 } })) return fail('link-required');
      try {
        const now = new Date();
        const inserted = await users.insertOne({
          email,
          password: null,
          authProvider: 'zetsite',
          zetsiteUserId: grant.owner.id,
          zetsiteEmail: grant.owner.email,
          isVerified: true,
          tenantId: null,
          isOnboarded: false,
          role: null,
          createdAt: now,
        });
        user = await users.findOne({ _id: inserted.insertedId });
      } catch {
        // Lost a race with another sign-up using this email or ZetSite account.
        return fail('link-required');
      }
    }
    if (!user) return fail('failed');

    // No business yet: make it from the ZetSite store instead of showing the onboarding form.
    if (!user.tenantId) {
      const slug = await createUniqueBusinessSlug(grant.storeName || 'My store');
      const business = await db.collection('businesses').insertOne({
        ownerId: user._id,
        name: grant.storeName || 'My store',
        slug,
        businessType: null,
        phone: null,
        channels: ['Website'],
        monthlyOrders: null,
        teamSize: null,
        currency: 'BDT',
        country: 'Bangladesh',
        installedPlugins: [],
        createdVia: 'zetsite',
        createdAt: new Date(),
      });
      const tenantId = business.insertedId.toString();
      await users.updateOne({ _id: user._id }, { $set: { tenantId, isOnboarded: true, role: 'owner', updatedAt: new Date() } });
      user = { ...user, tenantId, isOnboarded: true, role: 'owner' };
    }

    // zetsite issued a fresh store token with this sign-in (and retired the old one), so the
    // connection is saved every time, not only the first.
    let destination = '/home';
    try {
      const attached = await attachStore(user._id.toString(), grant);
      if (attached?.isNew) destination = `/setup/zetsite?store=${attached.storeId}`;
    } catch (err) {
      logger.warn(`[zetsite login] could not connect store for user ${user._id}: ${(err as Error).message}`);
      destination = '/setup/zetsite?error=connect';
    }

    await notifyIfNewDevice(user as { _id: ObjectId; refreshTokens?: Array<{ userAgent: string | null }> }, req);
    const tenantId = user.tenantId ? String(user.tenantId) : null;
    setAuthCookie(res, signToken(user._id.toString(), user.email, tenantId, (user.role as TeamRole | undefined) ?? null));
    await issueRefreshSession(res, user._id.toString(), req);

    const business = tenantId ? await db.collection('businesses').findOne({ _id: new ObjectId(tenantId) }, { projection: { slug: 1 } }) : null;
    const origin = business?.slug ? workspaceUrlForSlug(business.slug) : appUrl();
    res.redirect(`${origin}${destination}`);
  } catch (err) {
    logger.error(`[zetsite login] callback failed: ${(err as Error).message}`);
    fail('failed');
  }
}
