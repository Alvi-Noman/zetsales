// Talks to zetsite (a separate storefront-builder product the same operator owns) as a connected
// platform, mirroring the shopifyClient.ts/wooClient.ts convention: one file per platform, parallel
// function names, no shared interface. Much thinner than either of those — zetsite's own API
// already returns a rich, pre-shaped product/order document (see productService.ts on zetsite's
// side), so there's no cursor pagination to juggle, no image-attachment follow-up calls, and no
// weight-unit/variation-diffing complexity to replicate.
//
// Auth is a real OAuth authorization-code flow scoped to one static trusted partner rather than a
// full dynamic client registry (see zetsite's auth-service/src/controllers/integrationController.ts
// for the other side) — appropriate here since these are two products the same person owns, not a
// public app marketplace. ZETSITE_API_URL is zetsite's own public app URL (the builder's origin);
// its nginx proxies /api/v1/auth/* to zetsite's auth-service and everything else under /api/* to
// zetsite's api-service, so both integration surfaces live under this one base.
import axios from 'axios';

function apiBase(): string {
  const base = process.env.ZETSITE_API_URL;
  if (!base) throw new Error('ZETSITE_API_URL is not configured');
  return base.replace(/\/$/, '');
}

function integrationSecret(): string {
  const secret = process.env.ZETSITE_INTEGRATION_SECRET;
  if (!secret) throw new Error('ZETSITE_INTEGRATION_SECRET is not configured');
  return secret;
}

// The exact callback zetsite's OAuth flow redirects the merchant's browser back to once they
// approve the consent screen — must match zetsite's own ZETSALES_REDIRECT_URI env var exactly.
export function zetSiteRedirectUri(): string {
  return `${process.env.PUBLIC_COMMERCE_URL || 'http://localhost:8081/api/v1/commerce'}/stores/zetsite/oauth/callback`;
}

// Step 1 of the OAuth flow: sends the merchant's browser to zetsite's own consent screen. Unlike
// Shopify's OAuth start (which needs a shop domain query param), zetsite's consent screen resolves
// which store is connecting from the merchant's own login cookie — so this is just a fixed URL plus
// the CSRF-style state token this app generated.
export function buildZetSiteAuthorizeUrl(state: string): string {
  const url = new URL(`${apiBase()}/oauth/authorize`);
  url.searchParams.set('redirect_uri', zetSiteRedirectUri());
  url.searchParams.set('state', state);
  return url.toString();
}

// Step 3: server-to-server exchange of the one-time code zetsite's callback handed back, gated by
// the shared secret header (proves this really is zetsales' backend, not whoever intercepted the
// code in transit).
// `owner` is the ZetSite account that approved (null from a zetsite too old to send it). zetsite
// doesn't verify emails, so link on `owner.id`, never match accounts on `owner.email`.
export async function exchangeZetSiteCode(code: string, redirectUri = zetSiteRedirectUri()): Promise<{
  accessToken: string;
  storeId: string;
  storeName: string;
  storeSlug: string;
  owner: { id: string; email: string } | null;
}> {
  const res = await axios.post(
    `${apiBase()}/api/v1/auth/integrations/token`,
    { code, redirectUri },
    { headers: { 'X-Integration-Secret': integrationSecret() } }
  );
  return { ...res.data, owner: res.data.owner ?? null };
}

export interface ZetSiteMedia {
  url: string;
  type: string;
}

export interface ZetSiteVariant {
  label: string;
  values: string[];
  price?: number;
  sku?: string;
  available: number;
  image?: string | null;
}

export interface ZetSiteProduct {
  id: string;
  title: string;
  handle: string;
  // Its page on the live store.
  url?: string | null;
  collections?: string[];
  description: string;
  media: ZetSiteMedia[];
  category: string;
  price?: number;
  compareAtPrice?: number;
  sku: string;
  // Stock of a product without options; null when zetsite doesn't count it (no limit).
  available?: number | null;
  options: { name: string; values: string[] }[];
  variants: ZetSiteVariant[];
  createdAt: string;
  updatedAt: string;
}

export interface ZetSiteOrderLine {
  productId: string | null;
  title: string;
  image: string | null;
  sku: string | null;
  variantIndex: number | null;
  variantLabel: string | null;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface ZetSiteOrder {
  id: string;
  productId: string | null;
  variantIndex: number | null;
  variantLabel: string | null;
  quantity: number;
  // Every line of the order; null on orders from before zetsite had a cart.
  items?: ZetSiteOrderLine[] | null;
  customer: { name: string; phone: string; address: string; email?: string | null };
  note?: string | null;
  shippingLabel: string;
  shippingCost: number;
  subtotal: number;
  total: number;
  status: 'new' | 'confirmed' | 'shipped' | 'cancelled';
  createdAt: string;
}

function authHeaders(accessToken: string) {
  return { Authorization: `Bearer ${accessToken}` };
}

export async function fetchZetSiteProducts(accessToken: string, page = 1): Promise<{ products: ZetSiteProduct[]; total: number; hasMore: boolean }> {
  const res = await axios.get(`${apiBase()}/api/v1/integrations/products`, { headers: authHeaders(accessToken), params: { page } });
  return res.data;
}

export async function fetchZetSiteOrders(accessToken: string, page = 1): Promise<{ orders: ZetSiteOrder[]; total: number; hasMore: boolean }> {
  const res = await axios.get(`${apiBase()}/api/v1/integrations/orders`, { headers: authHeaders(accessToken), params: { page } });
  return res.data;
}

// Checkouts a shopper started but didn't finish. Null from a zetsite too old to list them.
export async function fetchZetSiteCheckouts(accessToken: string, page = 1): Promise<{ checkouts: ZetSiteCheckout[]; total: number; hasMore: boolean } | null> {
  try {
    const res = await axios.get(`${apiBase()}/api/v1/integrations/checkouts`, { headers: authHeaders(accessToken), params: { page }, timeout: 15_000 });
    return res.data;
  } catch (err) {
    if ((err as { response?: { status?: number } }).response?.status === 404) return null;
    throw err;
  }
}

export interface ZetSiteCheckout {
  id: string;
  title: string;
  image: string | null;
  sku: string | null;
  variantLabel: string | null;
  quantity: number;
  unitPrice: number;
  customer: { name: string; phone: string; address: string };
  subtotal: number;
  total: number;
  createdAt: string;
  updatedAt?: string;
}

export async function fetchZetSiteStore(accessToken: string): Promise<{ name: string; url: string }> {
  const res = await axios.get(`${apiBase()}/api/v1/integrations/store`, { headers: authHeaders(accessToken), timeout: 10_000 });
  return res.data;
}

export async function fetchZetSiteCollections(accessToken: string): Promise<{ id: string; name: string; handle: string | null }[]> {
  const res = await axios.get(`${apiBase()}/api/v1/integrations/collections`, { headers: authHeaders(accessToken), timeout: 10_000 });
  return res.data.collections;
}

// A merchant's stock change in zetsite's own admin: `by` some units, or `to` a number when the
// variant wasn't counted before.
export interface ZetSiteStockEdit {
  id: string;
  productId: string;
  edits: { values: string[]; by?: number; to?: number }[];
}

export interface ZetSiteStock {
  variants: { values: string[]; available: number }[];
  // Orders and edits zetsite has counted that may not have reached us yet.
  orders: { id: string; lines: { variantIndex: number; quantity: number }[] }[];
  edits: ZetSiteStockEdit[];
}

export async function fetchZetSiteStock(accessToken: string, externalId: string): Promise<ZetSiteStock> {
  const res = await axios.get(`${apiBase()}/api/v1/integrations/products/${externalId}/stock`, { headers: authHeaders(accessToken), timeout: 10_000 });
  return res.data;
}

// Each change names the number it was worked out from; zetsite refuses it if that has moved since.
// Returns the positions it refused.
export async function updateZetSiteStock(accessToken: string, externalId: string, variants: { index: number; values: string[]; expected: number; available: number }[]): Promise<number[]> {
  const res = await axios.patch(`${apiBase()}/api/v1/integrations/products/${externalId}/stock`, { variants }, { headers: authHeaders(accessToken), timeout: 10_000 });
  return res.data.refused;
}

export interface ZetSiteProductWriteInput {
  title: string;
  description?: string | null;
  category?: string | null;
  images: string[];
  options: { name: string; values: string[] }[];
  variants: { sku?: string | null; price: number; compareAtPrice?: number | null; optionValues: string[]; image?: string | null; initialQuantity?: number | null }[];
}

// zetsite refuses an order for more than a variant's stock, so a new variant whose quantity wasn't
// given is sent as effectively unlimited instead of sold out. mapZetSiteProduct reads a number this
// size back as "not counted", so it never turns into real stock here.
const UNCOUNTED_STOCK = 999_999;
export const isUncountedZetSiteStock = (available: number) => available >= 900_000;

// `existingVariants` are the ones zetsite already has. Their stock is left out on purpose: zetsite
// counts it down as orders come in and keeps its own number when none is sent.
function toZetSiteBody(input: ZetSiteProductWriteInput, existingVariants: { optionValues: string[] }[] = []) {
  const known = new Set(existingVariants.map((v) => v.optionValues.join('|')));
  const [first] = input.variants;
  // zetsite stores a product without options as having no variants at all, only a price.
  const isSimple = input.options.length === 0 && input.variants.length === 1 && first.optionValues.length === 0;
  return {
    title: input.title,
    description: input.description || '',
    category: input.category || '',
    media: input.images.map((url) => ({ url, type: 'image' })),
    price: first?.price,
    compareAtPrice: first?.compareAtPrice ?? null,
    ...(isSimple ? { sku: first.sku || '' } : {}),
    options: input.options,
    variants: isSimple
      ? []
      : input.variants.map((v) => ({
          label: v.optionValues.join(' / ') || input.title,
          values: v.optionValues,
          price: v.price,
          sku: v.sku || undefined,
          ...(known.has(v.optionValues.join('|')) ? {} : { available: v.initialQuantity ?? UNCOUNTED_STOCK }),
          image: v.image ?? null,
        })),
  };
}

export async function createZetSiteProduct(accessToken: string, input: ZetSiteProductWriteInput, collectionIds: string[] = []): Promise<ZetSiteProduct> {
  const body = toZetSiteBody(input);
  // A new product without options starts with the quantity given here; with none it isn't counted
  // (no limit), the same as a variant. Afterwards the stock sync keeps it in step.
  const [only] = input.variants;
  const simpleStock = body.variants.length === 0 && only?.initialQuantity != null ? { available: only.initialQuantity } : {};
  const res = await axios.post(`${apiBase()}/api/v1/integrations/products`, { ...body, ...simpleStock, collections: collectionIds }, { headers: authHeaders(accessToken) });
  return res.data.product;
}

export async function updateZetSiteProduct(accessToken: string, externalId: string, input: ZetSiteProductWriteInput, existingVariants: { optionValues: string[] }[]): Promise<ZetSiteProduct> {
  const res = await axios.patch(`${apiBase()}/api/v1/integrations/products/${externalId}`, toZetSiteBody(input, existingVariants), { headers: authHeaders(accessToken) });
  return res.data.product;
}

export async function deleteZetSiteProduct(accessToken: string, externalId: string): Promise<void> {
  await axios.delete(`${apiBase()}/api/v1/integrations/products/${externalId}`, { headers: authHeaders(accessToken) });
}

export interface ZetSiteOrderStatusUpdate {
  status: 'new' | 'confirmed' | 'shipped' | 'cancelled';
  // Shown next to the order in zetsite's admin, which only has the four statuses above itself.
  stage: string;
  courier: string | null;
  trackingId: string | null;
}

export async function updateZetSiteOrderStatus(accessToken: string, externalId: string, update: ZetSiteOrderStatusUpdate): Promise<void> {
  await axios.patch(`${apiBase()}/api/v1/integrations/orders/${externalId}/status`, update, { headers: authHeaders(accessToken), timeout: 10_000 });
}

// Ends the connection on zetsite's side too, so it stops showing the store as managed here.
export async function revokeZetSiteConnection(accessToken: string): Promise<void> {
  await axios.delete(`${apiBase()}/api/v1/auth/integrations/connection`, { headers: authHeaders(accessToken), timeout: 10_000 });
}

// Tells zetsite where to deliver live product/order change events for this connection — zetsite
// dispatches one unified envelope shape ({event, storeId, data}) for every event rather than
// per-resource endpoints, so a single registration covers products and orders alike.
export async function registerZetSiteWebhook(accessToken: string, callbackUrl: string, events: string[]): Promise<void> {
  await axios.post(
    `${apiBase()}/api/v1/auth/integrations/webhooks`,
    { webhookUrl: callbackUrl, events },
    { headers: authHeaders(accessToken) }
  );
}
