import { ObjectId } from 'mongodb';
import { getDb } from '../utils/db.js';
import { fetchZetSiteStock, isUncountedZetSiteStock, updateZetSiteStock, type ZetSiteStockEdit } from './zetsiteClient.js';
import { resolveInventoryState } from './inventoryEffects.js';
import type { OrderStage } from '@zetsales/shared';

// Stock between zetsales and a zetsite store. The count kept here is the real one; zetsite holds
// "how many can still be ordered", which this works out and sends whenever it changes:
//
//   on hand − reserved (both here) − units in orders still waiting to be confirmed
//
// The last part matters because zetsite takes stock off the moment an order is placed, while here
// it is only reserved at Confirmed. Worked out this way an order changes nothing as it moves along,
// and a cancelled or returned one puts its units back on sale by itself.

const WAITING_STAGES: OrderStage[] = ['Pending', 'Flagged', 'On Hold'];

type Variant = { id: string; title: string; sku: string | null; optionValues: string[] };
export type ZetSiteStockProduct = { _id: ObjectId; externalId: string; title: string; variants: Variant[]; zetsiteStock?: Record<string, number> };

export const STOCK_PRODUCT_FIELDS = { externalId: 1, title: 1, variants: 1, zetsiteStock: 1 };

// Every product: zetsite shows a product without options as one variant with no option values,
// counted on the product itself (or not counted, which reads as uncounted stock, like a variant).
export const hasZetSiteStock = (p: ZetSiteStockProduct) => (p.variants ?? []).length > 0;

/** Units that can be ordered, per product id and variant id. Variants with no stock record are left out. */
export async function sellableStock(tenantId: string, storeId: string, products: ZetSiteStockProduct[]): Promise<Map<string, Map<string, number>>> {
  const db = getDb();
  const [levels, waiting] = await Promise.all([
    db
      .collection('inventoryLevels')
      .find({ tenantId, productId: { $in: products.map((p) => p._id.toString()) } }, { projection: { productId: 1, variantId: 1, onHand: 1, reserved: 1 } })
      .toArray(),
    db
      .collection('orders')
      .find({ tenantId, storeId, stage: { $in: WAITING_STAGES } }, { projection: { stage: 1, heldFromStage: 1, lineItems: 1 } })
      .toArray(),
  ]);

  const free = new Map<string, Map<string, number>>();
  for (const level of levels) {
    const product = free.get(level.productId) ?? new Map<string, number>();
    product.set(level.variantId, (product.get(level.variantId) ?? 0) + (level.onHand ?? 0) - (level.reserved ?? 0));
    free.set(level.productId, product);
  }

  // An order line names its variant by label, which stays put when variants are added or removed.
  const byLabel = new Map<string, { productId: string; variantId: string }>();
  const bySku = new Map<string, { productId: string; variantId: string }>();
  // A line for a product without options has no variant label, only the product's SKU.
  const simpleBySku = new Map<string, { productId: string; variantId: string }>();
  for (const p of products) {
    for (const v of p.variants ?? []) {
      const at = { productId: p._id.toString(), variantId: v.id };
      byLabel.set(`${p.externalId}|${v.title}`, at);
      if (v.sku) bySku.set(`${v.sku}|${v.title}`, at);
      if (v.sku && !v.optionValues?.length && p.variants.length === 1) simpleBySku.set(v.sku, at);
    }
  }
  for (const order of waiting) {
    if (resolveInventoryState(order.stage, order.heldFromStage) !== 'none') continue;
    for (const line of order.lineItems ?? []) {
      const externalId = String(line.variantId ?? '').split(':')[0];
      const at =
        byLabel.get(`${externalId}|${line.variant}`) ??
        bySku.get(`${line.sku}|${line.variant}`) ??
        (line.variant == null && line.sku ? simpleBySku.get(line.sku) : undefined);
      const product = at && free.get(at.productId);
      if (product?.has(at!.variantId)) product.set(at!.variantId, product.get(at!.variantId)! - (line.quantity || 0));
    }
  }
  return free;
}

/**
 * Brings one product's stock in line. `push` sends the count from here to zetsite. `adopt` takes
 * zetsite's count instead: used when a store is connected, since until then the merchant kept
 * stock there.
 */
export async function syncProductStock(accessToken: string, tenantId: string, storeId: string, product: ZetSiteStockProduct, mode: 'push' | 'adopt'): Promise<void> {
  const db = getDb();
  const productId = product._id.toString();
  const remote = await fetchZetSiteStock(accessToken, product.externalId);

  // What zetsite has already counted but hasn't reached us. Looked up before our own count, so
  // something arriving in between is at worst counted twice (too few on sale) until the next pass.
  const orderIds = remote.orders.map((o) => o.id);
  const editIds = remote.edits.map((e) => e.id);
  const [knownOrders, knownEdits] = await Promise.all([
    db.collection('orders').find({ tenantId, storeId, externalId: { $in: orderIds } }, { projection: { externalId: 1 } }).toArray(),
    db.collection<{ _id: string }>('zetsiteStockEdits').find({ _id: { $in: editIds } }).toArray(),
  ]);
  const seenOrders = new Set(knownOrders.map((o) => o.externalId));
  const seenEdits = new Set(knownEdits.map((e) => e._id));
  const newOrders = remote.orders.filter((o) => !seenOrders.has(o.id));
  const newEdits = remote.edits.filter((e) => !seenEdits.has(e.id));

  const stock = (await sellableStock(tenantId, storeId, [product])).get(productId) ?? new Map<string, number>();
  const changes: { index: number; values: string[]; expected: number; available: number }[] = [];
  const agreed: Record<string, number> = {};
  // The number the Products page shows.
  const shown: Record<string, number> = {};

  for (const [index, theirs] of remote.variants.entries()) {
    const key = theirs.values.join('|');
    const variant = product.variants.find((v) => v.optionValues.join('|') === key);
    const ours = variant && stock.get(variant.id);
    if (!variant || ours === undefined) continue;

    let expected = ours;
    for (const { edits } of newEdits) {
      for (const edit of edits) if (edit.values.join('|') === key) expected = edit.to ?? expected + (edit.by ?? 0);
    }
    for (const { lines } of newOrders) for (const l of lines) if (l.variantIndex === index) expected -= l.quantity;

    const uncounted = isUncountedZetSiteStock(theirs.available);
    if (mode === 'adopt') {
      if (!uncounted && theirs.available !== expected) {
        await changeOnHand(tenantId, productId, variant.id, theirs.available - expected, 'Stock count from ZetSite');
      }
      agreed[variant.id] = uncounted ? ours : ours + theirs.available - expected;
      continue;
    }
    agreed[variant.id] = ours;
    // Nobody has counted this one yet, here or there. Leave it on sale until someone does.
    if (uncounted && ours <= 0) continue;
    const available = Math.max(0, expected);
    shown[`variants.${product.variants.indexOf(variant)}.inventory`] = available;
    if (available !== theirs.available) changes.push({ index, values: theirs.values, expected: theirs.available, available });
  }

  const refused = changes.length ? await updateZetSiteStock(accessToken, product.externalId, changes) : [];
  // Only remembered when there is nothing left in between; otherwise the next pass looks again.
  if (!refused.length && !newOrders.length && !newEdits.length) {
    await db.collection('products').updateOne({ _id: product._id, variants: product.variants }, { $set: { zetsiteStock: agreed, ...shown } });
  }
}

async function changeOnHand(tenantId: string, productId: string, variantId: string, delta: number, reason: string) {
  if (!delta) return;
  const db = getDb();
  const levels = await db.collection('inventoryLevels').find({ tenantId, productId, variantId }).toArray();
  const level = levels.sort((a, b) => b.onHand - b.reserved - (a.onHand - a.reserved))[0];
  if (!level) return;
  const now = new Date();
  const before = await db
    .collection('inventoryLevels')
    .findOneAndUpdate({ _id: level._id }, [{ $set: { onHand: { $max: [0, { $add: ['$onHand', delta] }] }, updatedAt: now } }], { returnDocument: 'before' });
  if (!before) return;
  const after = Math.max(0, before.onHand + delta);
  const actual = after - before.onHand;
  if (!actual) return;
  await db.collection('inventoryMovements').insertOne({
    tenantId,
    productId,
    variantId,
    sku: level.sku ?? null,
    productTitle: level.productTitle ?? null,
    variantLabel: level.variantLabel ?? null,
    warehouseId: level.warehouseId,
    warehouseName: level.warehouseName,
    bin: level.bin,
    quantityBefore: before.onHand,
    quantityAfter: after,
    delta: actual,
    quantity: Math.abs(actual),
    unitCost: level.unitCost ?? null,
    valueDelta: level.unitCost != null ? actual * level.unitCost : null,
    cogsValue: null,
    reason,
    note: null,
    createdAt: now,
  });
}

/**
 * The merchant changed stock in zetsite's own admin. Returns false when the product isn't here yet,
 * so zetsite sends it again later.
 */
export async function applyZetSiteStockEdit(tenantId: string, storeId: string, edit: ZetSiteStockEdit): Promise<boolean> {
  const db = getDb();
  const product = (await db.collection('products').findOne({ tenantId, storeId, externalId: edit.productId })) as ZetSiteStockProduct | null;
  if (!product) return false;
  try {
    // The same edit can be delivered twice; it must only count once.
    await db.collection<{ _id: string; createdAt: Date }>('zetsiteStockEdits').insertOne({ _id: edit.id, createdAt: new Date() });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return true;
    throw err;
  }
  const stock = (await sellableStock(tenantId, storeId, [product])).get(product._id.toString());
  for (const { values, by, to } of edit.edits) {
    const variant = product.variants.find((v) => v.optionValues.join('|') === values.join('|'));
    const ours = variant && stock?.get(variant.id);
    if (!variant || ours === undefined) continue;
    await changeOnHand(tenantId, product._id.toString(), variant.id, to !== undefined ? to - ours : (by ?? 0), 'Stock edited on ZetSite');
  }
  return true;
}

/**
 * zetsite has no variant ids, so a variant goes by its position and that shifts when one before it
 * is removed. Moves each stock record along with its variant; one whose variant is gone is kept,
 * set aside, so its history and cost aren't lost.
 */
export async function realignZetSiteStock(tenantId: string, productId: string, before: Variant[], after: Variant[]): Promise<void> {
  const levels = getDb().collection('inventoryLevels');
  const keyOf = (v: Variant) => (v.optionValues ?? []).join('|');
  const idNow = new Map(after.map((v) => [keyOf(v), v.id]));
  const taken = new Set(before.flatMap((v) => idNow.get(keyOf(v)) ?? []));
  const moves: { from: string; to: string }[] = [];
  for (const v of before) {
    // Same place, same number of variants, different name: it was renamed.
    const renamed = before.length === after.length && !taken.has(v.id);
    const to = idNow.get(keyOf(v)) ?? (renamed ? v.id : `removed:${v.id}:${Date.now()}`);
    if (to !== v.id) moves.push({ from: v.id, to });
  }
  // Through a temporary id, since two variants may swap places and ids must stay unique.
  for (const { from } of moves) await levels.updateMany({ tenantId, productId, variantId: from }, { $set: { variantId: `moving:${from}` } });
  for (const { from, to } of moves) await levels.updateMany({ tenantId, productId, variantId: `moving:${from}` }, { $set: { variantId: to } });
  for (const v of after) {
    const label = v.optionValues?.length ? v.optionValues.join(' / ') : v.title;
    await levels.updateMany({ tenantId, productId, variantId: v.id, $or: [{ sku: { $ne: v.sku } }, { variantLabel: { $ne: label } }] }, { $set: { sku: v.sku, variantLabel: label } });
  }
}
