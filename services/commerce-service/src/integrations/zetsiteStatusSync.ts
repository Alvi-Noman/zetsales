import { ObjectId } from 'mongodb';
import { getDb } from '../utils/db.js';
import { decryptSecret } from '../utils/crypto.js';
import logger from '../utils/logger.js';
import { updateZetSiteOrderStatus } from './zetsiteClient.js';
import { mapZetSalesStageToZetSiteStatus } from './orderStatusMapper.js';

// Keeps every zetsite order's status in step with its stage here. An order can change stage from
// many places (a single edit, a bulk action, a courier webhook, a pickup manifest, the returns
// queue), so rather than each of them having to remember to notify zetsite, this compares what was
// last sent (`zetsiteSync`) with where the order is now and sends whatever differs. A failed send
// simply still differs on the next pass, which is also what makes it retry.
const POLL_MS = 15_000;
const BATCH = 100;
const LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;
const STORE_ERROR_RETRY_MS = 10 * 60 * 1000;

let running = false;
let rerun = false;

async function syncOrder(order: any) {
  const db = getDb();
  const now = Date.now();
  const orders = db.collection('orders');
  const trackingId = order.courierTrackingId ?? null;
  const markSent = () =>
    orders.updateOne({ _id: order._id }, { $set: { zetsiteSync: { stage: order.stage, trackingId, at: new Date() } }, $unset: { zetsiteSyncNextAt: '', zetsiteSyncAttempts: '' } });
  const retryIn = (ms: number) =>
    orders.updateOne({ _id: order._id }, { $set: { zetsiteSyncNextAt: new Date(now + ms) }, $inc: { zetsiteSyncAttempts: 1 } });

  const status = mapZetSalesStageToZetSiteStatus(order.stage);
  const store = await db.collection('stores').findOne({ _id: new ObjectId(order.storeId), tenantId: order.tenantId });
  if (!store || !status) {
    await markSent(); // store disconnected, or a stage zetsite has no word for — nothing to send
    return;
  }
  if (store.status !== 'connected') {
    await retryIn(STORE_ERROR_RETRY_MS);
    return;
  }

  let accessToken: string;
  try {
    accessToken = decryptSecret(store.credentials.accessToken);
  } catch {
    await markZetSiteStoreDisconnected(store._id, 'saved access could not be read');
    await retryIn(STORE_ERROR_RETRY_MS);
    return;
  }

  try {
    await updateZetSiteOrderStatus(accessToken, order.externalId, {
      status,
      stage: order.stage,
      courier: order.courierPartner ?? null,
      trackingId,
    });
    await markSent();
  } catch (err) {
    const httpStatus = (err as { response?: { status?: number } }).response?.status;
    if (httpStatus === 404) {
      await markSent(); // deleted on zetsite — there is nothing left to update
      return;
    }
    if (httpStatus === 401) await markZetSiteStoreDisconnected(store._id, 'access was revoked');
    await retryIn(Math.min(MAX_BACKOFF_MS, 15_000 * 2 ** Math.min(order.zetsiteSyncAttempts ?? 0, 8)));
    logger.warn(`[zetsite] Could not push order status for ${order.externalId}: ${(err as Error).message}`);
  }
}

// Shows the store as "Error" on Integrations, so the merchant knows to connect it again (which
// sets it back to connected and lets the waiting updates through).
export async function markZetSiteStoreDisconnected(storeId: ObjectId, reason: string) {
  await getDb().collection('stores').updateOne({ _id: storeId }, { $set: { status: 'error', updatedAt: new Date() } });
  logger.warn(`[zetsite] Store ${storeId.toString()} needs to be reconnected: ${reason}`);
}

async function syncPending() {
  const now = new Date();
  const pending = await getDb()
    .collection('orders')
    .find({
      platform: 'zetsite',
      updatedAt: { $gte: new Date(now.getTime() - LOOKBACK_MS) },
      // Manual and split orders belong to a zetsite store too, but only exist here.
      externalId: { $regex: /^[a-f0-9]{24}$/ },
      zetsiteSyncNextAt: { $not: { $gt: now } },
      $expr: {
        $or: [
          { $ne: ['$stage', '$zetsiteSync.stage'] },
          { $ne: [{ $ifNull: ['$courierTrackingId', null] }, { $ifNull: ['$zetsiteSync.trackingId', null] }] },
        ],
      },
    })
    .project({ tenantId: 1, storeId: 1, externalId: 1, stage: 1, courierPartner: 1, courierTrackingId: 1, zetsiteSyncAttempts: 1 })
    .sort({ updatedAt: 1 })
    .limit(BATCH)
    .toArray();
  for (const order of pending) await syncOrder(order);
  return pending.length;
}

// Also called right after a single order is edited, so zetsite updates at once rather than on the
// next pass. Never throws: nothing here may fail the staff member's own request.
export async function syncZetSiteOrderStatuses(): Promise<void> {
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  try {
    do {
      rerun = false;
      while ((await syncPending()) === BATCH);
    } while (rerun);
  } catch (err) {
    logger.warn(`[zetsite] Order status sync failed: ${(err as Error).message}`);
  } finally {
    running = false;
  }
}

export function startZetSiteStatusSync() {
  setInterval(() => void syncZetSiteOrderStatuses(), POLL_MS).unref();
  void syncZetSiteOrderStatuses();
}
