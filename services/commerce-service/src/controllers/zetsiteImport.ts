import { ObjectId } from 'mongodb';
import { getDb } from '../utils/db.js';
import { decryptSecret } from '../utils/crypto.js';
import logger from '../utils/logger.js';
import { fetchZetSiteOrders, fetchZetSiteProducts, fetchZetSiteStore, type ZetSiteProduct } from '../integrations/zetsiteClient.js';
import { hasZetSiteStock, STOCK_PRODUCT_FIELDS, syncProductStock, type ZetSiteStockProduct } from '../integrations/zetsiteStock.js';
import type { ZetSiteOrderWebhook } from '../integrations/orderStatusMapper.js';
import { upsertZetSiteOrder } from './ordersController.js';
import { upsertZetSiteProductFromWebhook } from './productsController.js';

const MAX_ORDERS = 20_000;
const syncing = new Set<string>();
export const isZetSiteStoreSyncing = (storeId: string) => syncing.has(storeId);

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
    const accessToken = decryptSecret(store.credentials.accessToken);
    const { url: storeUrl } = await fetchZetSiteStore(accessToken);

    const orders: ZetSiteOrderWebhook[] = [];
    for (let page = 1, hasMore = true; hasMore && orders.length < MAX_ORDERS; page += 1) {
      const result = await fetchZetSiteOrders(accessToken, page);
      orders.push(...result.orders);
      hasMore = result.hasMore;
    }

    // zetsite takes stock off when an order is placed; here it comes off when the order is
    // delivered. Adding open orders back on gives the number physically on the shelf, so those
    // orders aren't taken off twice. Only used the first time a variant is seen here.
    const openUnits = new Map<string, number>();
    for (const order of orders) {
      if (order.status === 'cancelled') continue;
      for (const line of order.items ?? [order]) {
        if (line.productId == null || line.variantIndex == null) continue;
        const key = `${line.productId}:${line.variantIndex}`;
        openUnits.set(key, (openUnits.get(key) ?? 0) + line.quantity);
      }
    }

    for (let page = 1, hasMore = true; hasMore; page += 1) {
      const result = await fetchZetSiteProducts(accessToken, page);
      for (const product of result.products) {
        await upsertZetSiteProductFromWebhook(store.tenantId, storeId, storeUrl, withOpenUnits(product, openUnits));
      }
      hasMore = result.hasMore;
    }

    // Oldest first, so returning customers and duplicates are judged in the order things happened.
    for (const order of orders.reverse()) await upsertZetSiteOrder(store.tenantId, storeId, order);

    // First time since connecting: the merchant kept stock on zetsite until now, so its count is
    // the right one. From here on the count in zetsales is, and the stock sync takes over.
    if (!store.zetsiteReady) {
      const products = (await db.collection('products').find({ tenantId: store.tenantId, storeId }, { projection: STOCK_PRODUCT_FIELDS }).toArray()) as unknown as ZetSiteStockProduct[];
      for (const product of products.filter(hasZetSiteStock)) await syncProductStock(accessToken, store.tenantId, storeId, product, 'adopt');
    }

    await db.collection('stores').updateOne({ _id: store._id }, { $set: { lastSyncedAt: new Date(), storeUrl, zetsiteReady: true } });
    logger.info(`[zetsite] Synced store ${storeId}: ${orders.length} orders`);
  } catch (err) {
    logger.warn(`[zetsite] Store sync failed for ${storeId}: ${(err as Error).message}`);
  } finally {
    syncing.delete(storeId);
  }
}

function withOpenUnits(product: ZetSiteProduct, openUnits: Map<string, number>): ZetSiteProduct {
  return {
    ...product,
    variants: (product.variants ?? []).map((v, index) => ({ ...v, available: (v.available ?? 0) + (openUnits.get(`${product.id}:${index}`) ?? 0) })),
  };
}
