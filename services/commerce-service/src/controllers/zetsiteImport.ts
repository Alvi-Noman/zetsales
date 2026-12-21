import { ObjectId } from 'mongodb';
import { getDb } from '../utils/db.js';
import { decryptSecret } from '../utils/crypto.js';
import logger from '../utils/logger.js';
import { fetchZetSiteCheckouts, fetchZetSiteOrders, fetchZetSiteProducts, fetchZetSiteStore, type ZetSiteProduct } from '../integrations/zetsiteClient.js';
import { upsertZetSiteAbandonedCheckout } from './abandonedCheckoutsController.js';
import { hasZetSiteStock, STOCK_PRODUCT_FIELDS, syncProductStock, type ZetSiteStockProduct } from '../integrations/zetsiteStock.js';
import type { ZetSiteOrderWebhook } from '../integrations/orderStatusMapper.js';
import { upsertZetSiteOrder } from './ordersController.js';
import { upsertZetSiteProductFromWebhook } from './productsController.js';

const MAX_ORDERS = 20_000;
const syncing = new Set<string>();
export const isZetSiteStoreSyncing = (storeId: string) => syncing.has(storeId);

// What the first-import screen animates: saved on the store as `syncProgress` while a sync runs.
export type ZetSiteSyncPhase = 'connecting' | 'reading' | 'products' | 'orders' | 'stock' | 'done' | 'failed';
interface SyncProgress {
  phase: ZetSiteSyncPhase;
  productsDone: number;
  productsTotal: number | null;
  ordersDone: number;
  ordersTotal: number | null;
  error?: string;
}

// Writes at most every 400ms (plus every phase change), so a large import doesn't turn into one
// database write per product.
function progressWriter(storeId: ObjectId) {
  const progress: SyncProgress = { phase: 'connecting', productsDone: 0, productsTotal: null, ordersDone: 0, ordersTotal: null };
  let lastWrite = 0;
  const write = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastWrite < 400) return;
    lastWrite = now;
    await getDb()
      .collection('stores')
      .updateOne({ _id: storeId }, { $set: { syncProgress: { ...progress, updatedAt: new Date() } } })
      .catch(() => undefined);
  };
  return {
    progress,
    phase: (phase: ZetSiteSyncPhase) => {
      progress.phase = phase;
      return write(true);
    },
    tick: () => write(),
  };
}

// Brings a zetsite store fully in line: every product, then every order. Runs on its own when a
// store is connected (so the merchant sees their shop here without pressing Import) and again from
// Resync. Safe to repeat: orders already here are left as staff have them.
export async function syncZetSiteStore(storeId: string): Promise<void> {
  if (syncing.has(storeId)) return;
  syncing.add(storeId);
  try {
    const db = getDb();
    const store = await db.collection('stores').findOne({ _id: new ObjectId(storeId) });
    if (!store) return;
    const tracker = progressWriter(store._id);
    const { progress } = tracker;
    await tracker.phase('connecting');
    try {
      const accessToken = decryptSecret(store.credentials.accessToken);
      const { url: storeUrl } = await fetchZetSiteStore(accessToken);

      await tracker.phase('reading');
      const orders: ZetSiteOrderWebhook[] = [];
      for (let page = 1, hasMore = true; hasMore && orders.length < MAX_ORDERS; page += 1) {
        const result = await fetchZetSiteOrders(accessToken, page);
        orders.push(...result.orders);
        hasMore = result.hasMore;
        progress.ordersTotal = Math.min(result.total ?? orders.length, MAX_ORDERS);
        await tracker.tick();
      }
      progress.ordersTotal = orders.length;

      // zetsite takes stock off when an order is placed; here it comes off when the order is
      // delivered. Adding open orders back on gives the number physically on the shelf, so those
      // orders aren't taken off twice. Only used the first time a variant is seen here.
      const openUnits = new Map<string, number>();
      for (const order of orders) {
        if (order.status === 'cancelled') continue;
        for (const line of order.items ?? [order]) {
          if (line.productId == null) continue;
          // A product without options has no variant index; its stock is the product's own.
          const key = `${line.productId}:${line.variantIndex ?? 'product'}`;
          openUnits.set(key, (openUnits.get(key) ?? 0) + line.quantity);
        }
      }

      await tracker.phase('products');
      for (let page = 1, hasMore = true; hasMore; page += 1) {
        const result = await fetchZetSiteProducts(accessToken, page);
        progress.productsTotal = result.total ?? null;
        for (const product of result.products) {
          await upsertZetSiteProductFromWebhook(store.tenantId, storeId, storeUrl, withOpenUnits(product, openUnits));
          progress.productsDone += 1;
          await tracker.tick();
        }
        hasMore = result.hasMore;
      }
      progress.productsTotal = progress.productsDone;

      // Oldest first, so returning customers and duplicates are judged in the order things happened.
      await tracker.phase('orders');
      for (const order of orders.reverse()) {
        await upsertZetSiteOrder(store.tenantId, storeId, order);
        progress.ordersDone += 1;
        await tracker.tick();
      }

      // Extra, not essential: a hiccup here mustn't fail the whole import.
      await importCheckouts(accessToken, store.tenantId, storeId).catch((err) =>
        logger.warn(`[zetsite] Could not import incomplete orders for ${storeId}: ${(err as Error).message}`)
      );

      await tracker.phase('stock');

      // First time since connecting: the merchant kept stock on zetsite until now, so its count is
      // the right one. From here on the count in zetsales is, and the stock sync takes over.
      if (!store.zetsiteReady) {
        const products = (await db.collection('products').find({ tenantId: store.tenantId, storeId }, { projection: STOCK_PRODUCT_FIELDS }).toArray()) as unknown as ZetSiteStockProduct[];
        for (const product of products.filter(hasZetSiteStock)) await syncProductStock(accessToken, store.tenantId, storeId, product, 'adopt');
      }

      await db.collection('stores').updateOne({ _id: store._id }, { $set: { lastSyncedAt: new Date(), storeUrl, zetsiteReady: true } });
      await tracker.phase('done');
      logger.info(`[zetsite] Synced store ${storeId}: ${orders.length} orders`);
    } catch (err) {
      progress.error = (err as Error).message;
      await tracker.phase('failed');
      throw err;
    }
  } catch (err) {
    logger.warn(`[zetsite] Store sync failed for ${storeId}: ${(err as Error).message}`);
  } finally {
    syncing.delete(storeId);
  }
}

// Incomplete orders: checkouts started on zetsite but not finished. Live events only carry new
// ones, so the ones from before the store was connected come in here. Ones zetsite no longer has
// (placed, or deleted there while nothing was listening) are removed, but only after a full read.
async function importCheckouts(accessToken: string, tenantId: string, storeId: string) {
  const startedAt = new Date();
  const seen: string[] = [];
  for (let page = 1, hasMore = true; hasMore; page += 1) {
    const result = await fetchZetSiteCheckouts(accessToken, page);
    if (!result) return; // zetsite can't list them yet
    for (const checkout of result.checkouts) {
      await upsertZetSiteAbandonedCheckout(tenantId, storeId, checkout);
      seen.push(checkout.id);
    }
    hasMore = result.hasMore;
  }
  // Anything touched since the read began came in live meanwhile, and stays.
  await getDb()
    .collection('abandonedCheckouts')
    .deleteMany({ tenantId, storeId, platform: 'zetsite', externalId: { $nin: seen }, updatedAt: { $lt: startedAt } });
}

function withOpenUnits(product: ZetSiteProduct, openUnits: Map<string, number>): ZetSiteProduct {
  const ownOpen = openUnits.get(`${product.id}:product`) ?? 0;
  return {
    ...product,
    available: typeof product.available === 'number' ? product.available + ownOpen : product.available,
    variants: (product.variants ?? []).map((v, index) => ({ ...v, available: (v.available ?? 0) + (openUnits.get(`${product.id}:${index}`) ?? 0) })),
  };
}
