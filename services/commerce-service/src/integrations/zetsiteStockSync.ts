import { setTimeout as sleep } from 'timers/promises';
import { getDb } from '../utils/db.js';
import { decryptSecret } from '../utils/crypto.js';
import logger from '../utils/logger.js';
import { fetchZetSiteStore } from './zetsiteClient.js';
import { markZetSiteStoreDisconnected } from './zetsiteStatusSync.js';
import { hasZetSiteStock, sellableStock, STOCK_PRODUCT_FIELDS, syncProductStock, type ZetSiteStockProduct } from './zetsiteStock.js';
import { isZetSiteStoreSyncing, syncZetSiteStore } from '../controllers/zetsiteImport.js';

// Stock changes in many places (receiving, transfers, write-offs, order stages, returns), so like
// the order status sync this doesn't wait to be told. Every few seconds it checks whether anything
// moved for a store, compares what can be sold now with what zetsite last agreed to, and sends the
// products that differ. Every tenth minute it looks at everything, whatever the timestamps say.
const POLL_MS = 10_000;
const FULL_PASS_MS = 10 * 60_000;
const RECHECK_MS = 60_000;
// A stage change is written just before its stock moves. Counting again after a moment keeps that
// gap from being sent out as real stock.
const SETTLE_MS = 1_500;

const checkedAt = new Map<string, number>();
const lastFullPass = new Map<string, number>();
let running = false;

async function anythingChanged(tenantId: string, storeId: string, since: Date): Promise<boolean> {
  const db = getDb();
  const one = { projection: { _id: 1 } };
  const changed = await Promise.all([
    db.collection('inventoryLevels').findOne({ tenantId, updatedAt: { $gte: since } }, one),
    db.collection('orders').findOne({ platform: 'zetsite', updatedAt: { $gte: since }, tenantId, storeId }, one),
    // Cleared whenever the product itself changes.
    db.collection('products').findOne({ tenantId, storeId, zetsiteStock: { $exists: false } }, one),
  ]);
  return changed.some(Boolean);
}

function outOfStep(products: ZetSiteStockProduct[], stock: Map<string, Map<string, number>>) {
  return products.filter((p) => {
    const now = stock.get(p._id.toString());
    return !p.zetsiteStock || (p.variants ?? []).some((v) => now?.has(v.id) && now.get(v.id) !== p.zetsiteStock![v.id]);
  });
}

// The address follows the merchant's primary domain, which they can change at any time.
async function refreshStoreUrl(store: any, accessToken: string) {
  const { url } = await fetchZetSiteStore(accessToken);
  if (!url || url === store.storeUrl) return;
  const db = getDb();
  await db.collection('stores').updateOne({ _id: store._id }, { $set: { storeUrl: url } });
  // Products carry their full link; fetch them again with the new one.
  if (store.storeUrl) void syncZetSiteStore(store._id.toString());
}

async function syncStore(store: any) {
  const db = getDb();
  const storeId = store._id.toString();
  if (isZetSiteStoreSyncing(storeId)) return;
  const now = Date.now();
  const full = now - (lastFullPass.get(storeId) ?? 0) >= FULL_PASS_MS;

  if (!store.zetsiteReady) {
    // Its first import didn't finish, so the numbers here can't be trusted yet. Try that again.
    if (full) {
      lastFullPass.set(storeId, now);
      await syncZetSiteStore(storeId);
    }
    return;
  }
  // Looks back a little further than the last check, for writes that were under way during it.
  const since = new Date((checkedAt.get(storeId) ?? 0) - 5_000);
  if (!full && !(await anythingChanged(store.tenantId, storeId, since))) {
    checkedAt.set(storeId, now);
    return;
  }

  let accessToken: string;
  try {
    accessToken = decryptSecret(store.credentials.accessToken);
  } catch {
    await markZetSiteStoreDisconnected(store._id, 'saved access could not be read');
    return;
  }

  try {
    if (full) await refreshStoreUrl(store, accessToken);
    const all = (await db.collection('products').find({ tenantId: store.tenantId, storeId }, { projection: STOCK_PRODUCT_FIELDS }).toArray()) as unknown as ZetSiteStockProduct[];
    const products = all.filter(hasZetSiteStock);
    const changed = outOfStep(products, await sellableStock(store.tenantId, storeId, products));
    let settled = true;
    if (changed.length) {
      const first = await sellableStock(store.tenantId, storeId, changed);
      await sleep(SETTLE_MS);
      const second = await sellableStock(store.tenantId, storeId, changed);
      for (const product of changed) {
        const id = product._id.toString();
        if (JSON.stringify([...(first.get(id) ?? [])]) !== JSON.stringify([...(second.get(id) ?? [])])) {
          settled = false;
          continue;
        }
        try {
          await syncProductStock(accessToken, store.tenantId, storeId, product, 'push');
        } catch (err) {
          const status = (err as { response?: { status?: number } }).response?.status;
          if (status === 401) throw err;
          if (status === 404) continue; // removed on zetsite; its own event cleans up here
          settled = false;
          logger.warn(`[zetsite] Could not sync stock for product ${product.externalId}: ${(err as Error).message}`);
          if (!status) throw err; // can't reach zetsite at all, so don't try the rest one by one
        }
      }
    }
    if (full) lastFullPass.set(storeId, now);
    if (settled) checkedAt.set(storeId, now);
  } catch (err) {
    if ((err as { response?: { status?: number } }).response?.status === 401) await markZetSiteStoreDisconnected(store._id, 'access was revoked');
    else logger.warn(`[zetsite] Stock sync failed for store ${storeId}: ${(err as Error).message}`);
  }
}

export async function syncZetSiteStock(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const stores = await getDb().collection('stores').find({ platform: 'zetsite', status: 'connected' }).toArray();
    for (const store of stores) await syncStore(store);
  } catch (err) {
    logger.warn(`[zetsite] Stock sync failed: ${(err as Error).message}`);
  } finally {
    running = false;
  }
}

// A store marked as disconnected may only have hit zetsite at a bad moment (it answered 401 while
// restarting). If its access still works, connect it again and fetch what was missed meanwhile;
// if access really was revoked, zetsite keeps refusing and it stays disconnected.
let rechecking = false;
export async function recheckDisconnectedZetSiteStores(): Promise<void> {
  if (rechecking) return;
  rechecking = true;
  try {
    const db = getDb();
    const stores = await db.collection('stores').find({ platform: 'zetsite', status: 'error' }).toArray();
    for (const store of stores) {
      try {
        await fetchZetSiteStore(decryptSecret(store.credentials.accessToken));
      } catch {
        continue; // still refused or unreachable; asked again on the next pass
      }
      // Only if nothing changed it since: the merchant may have just reconnected or removed it.
      const { modifiedCount } = await db
        .collection('stores')
        .updateOne(
          { _id: store._id, status: 'error', 'credentials.accessToken': store.credentials.accessToken },
          { $set: { status: 'connected', updatedAt: new Date() } }
        );
      if (!modifiedCount) continue;
      logger.info(`[zetsite] Store ${store._id.toString()} is reachable again, reconnected`);
      void syncZetSiteStore(store._id.toString());
    }
  } catch (err) {
    logger.warn(`[zetsite] Rechecking disconnected stores failed: ${(err as Error).message}`);
  } finally {
    rechecking = false;
  }
}

export function startZetSiteStockSync() {
  setInterval(() => void recheckDisconnectedZetSiteStores(), RECHECK_MS).unref();
  void recheckDisconnectedZetSiteStores();
  setInterval(() => void syncZetSiteStock(), POLL_MS).unref();
}
