import type { Response } from 'express';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { getDb } from '../utils/db.js';
import { decryptSecret } from '../utils/crypto.js';
import { resolveRange, bucketDate, bucketLabel, bucketIndexExpr, type TrendGranularity, type TrendWindow } from '../utils/dateRange.js';
import logger from '../utils/logger.js';
import type { AuthenticatedRequest } from '../middleware/authMiddleware.js';
import type { OrderDTO, OrderRiskDTO, OrderStage, RiskLabel, CourierStatusBucket, CourierPartner } from '@zetsales/shared';
import { COURIER_STATUS_BUCKETS, bucketForCourierStatus } from '@zetsales/shared';
import { fetchShopifyOrderCount, fetchShopifyOrders } from '../integrations/shopifyClient.js';
import { getValidShopifyAccessToken } from '../integrations/shopifyAuth.js';
import { fetchWooOrders } from '../integrations/wooClient.js';
import { fetchZetSiteOrders } from '../integrations/zetsiteClient.js';
import { syncZetSiteOrderStatuses } from '../integrations/zetsiteStatusSync.js';
import { applyInventoryStageEffect, checkFulfillmentReadiness, checkStockForConfirm, recordFulfillmentWarehouse, resolveInventoryState, resolveLineItemStock } from '../integrations/inventoryEffects.js';
import { createSteadfastConsignment } from '../integrations/steadfastClient.js';
import { createPathaoOrder } from '../integrations/pathaoClient.js';
import { getConnectedCourier, markCourierUsed, decryptSteadfastCredentials, decryptPathaoCredentials, resolveCourierCharge, resolveCourierReturnCharge } from './couriersController.js';
import { detectZoneTier } from '../integrations/zoneDetection.js';
import { resolveActiveClaim, shouldUseCallClaim, CLAIM_STALE_MS } from '../utils/claim.js';
import { maybeAutoFlagForFraud, isFraudCheckerInstalled } from '../utils/fraudChecks.js';
import { dispatchAppWebhook } from '../utils/appEvents.js';
import { getSteadfastFraudCheck } from '../integrations/steadfastFraudClient.js';
import { getPathaoFraudCheck } from '../integrations/pathaoFraudClient.js';
import { recordCourierFraudHistory, getCourierFraudHistory } from '../utils/courierFraudHistory.js';
import { normalizeBdPhone } from '../utils/phoneNormalize.js';
import { nextInvoiceNumberForStore } from '../utils/invoiceNumbers.js';
import {
  mapShopifyOrderStage,
  mapShopifyPaymentStatus,
  mapWooOrderStage,
  mapWooPaymentStatus,
  normalizePaymentMethod,
  shopifyOrderAddress,
  wooOrderAddress,
  shopifyOrderSubtotal,
  shopifyOrderShippingFee,
  wooOrderSubtotal,
  wooOrderShippingFee,
  WOO_INCOMPLETE_STATUSES,
  mapZetSiteOrderStage,
  mapZetSitePaymentStatus,
  zetSiteOrderAddress,
  zetSiteOrderLineItems,
  mapZetSalesStageToZetSiteStatus,
  type ShopifyOrderWebhook,
  type WooOrderWebhook,
  type ZetSiteOrderWebhook,
  type ZetSiteOrderStatus,
} from '../integrations/orderStatusMapper.js';
import { upsertWooAbandonedCheckout } from './abandonedCheckoutsController.js';

// Flat constant, not per-SKU/per-tenant — there's no order-history baseline to compute a "typical"
// quantity against yet. 5+ of the same SKU/variant on one line item is treated as worth a second
// look (likely a typo like "100" instead of "1"), not an automatic block/hold.
const UNUSUAL_QUANTITY_THRESHOLD = 5;

function toOrderDto(doc: any): OrderDTO {
  const lineItems = (doc.lineItems ?? []).map((li: any) => ({
    ...li,
    image: li.image ?? null,
    isUnusualQuantity: li.quantity >= UNUSUAL_QUANTITY_THRESHOLD,
  }));
  return {
    id: doc._id.toString(),
    storeId: doc.storeId,
    platform: doc.platform,
    externalId: doc.externalId,
    number: doc.number,
    invoiceNo: doc.invoiceNo ?? null,
    invoiceIssuedAt: doc.invoiceIssuedAt ? new Date(doc.invoiceIssuedAt).toISOString() : null,
    stage: doc.stage,
    heldFromStage: doc.heldFromStage ?? null,
    paymentStatus: doc.paymentStatus,
    paymentMethod: doc.paymentMethod ?? 'Other',
    subtotal: doc.subtotal ?? doc.total,
    shippingFee: doc.shippingFee ?? 0,
    discount: doc.discount ?? 0,
    advanceAmount: doc.advanceAmount ?? 0,
    total: doc.total,
    currency: doc.currency,
    tags: doc.tags ?? [],
    customerName: doc.customerName,
    customerPhone: doc.customerPhone,
    customerAltPhone: doc.customerAltPhone ?? null,
    customerEmail: doc.customerEmail ?? null,
    address: doc.address ?? null,
    lineItems,
    holdReason: doc.holdReason ?? null,
    cancelReason: doc.cancelReason ?? null,
    flagReason: doc.flagReason ?? null,
    wasShortOfStock: doc.wasShortOfStock ?? false,
    splitFromOrderId: doc.splitFromOrderId ?? null,
    splitFromOrderNumber: doc.splitFromOrderNumber ?? null,
    splitIntoOrderId: doc.splitIntoOrderId ?? null,
    splitIntoOrderNumber: doc.splitIntoOrderNumber ?? null,
    note: doc.note ?? null,
    customerNote: doc.customerNote ?? null,
    rescheduledFor: doc.rescheduledFor ? new Date(doc.rescheduledFor).toISOString() : null,
    isPriorityCall: doc.isPriorityCall ?? false,
    priorityNote: doc.priorityNote ?? null,
    isCustomerBlocked: false, // overwritten by attachBlockedFlags where relevant — not knowable from the doc alone
    isReturningCustomer: false, // overwritten by attachReturningFlags where relevant — needs a count across all of the phone's orders
    hasPossibleDuplicate: false, // overwritten by attachDuplicateFlags where relevant — needs a batched lookup across same-phone/same-day siblings
    hasUnusualQuantity: lineItems.some((li: { isUnusualQuantity: boolean }) => li.isUnusualQuantity),
    quantityFlagAcknowledged: doc.quantityFlagAcknowledged ?? false,
    riskLabel: null, // overwritten by attachRiskLabels where relevant — needs a batched lookup across the phone's history
    riskSuccessRate: null,
    steadfastFraudCheck: doc.steadfastFraudCheck
      ? {
          totalDelivered: doc.steadfastFraudCheck.totalDelivered,
          totalCancelled: doc.steadfastFraudCheck.totalCancelled,
          checkedAt: new Date(doc.steadfastFraudCheck.checkedAt).toISOString(),
        }
      : null,
    pathaoFraudCheck: doc.pathaoFraudCheck
      ? {
          totalDelivered: doc.pathaoFraudCheck.totalDelivered,
          totalCancelled: doc.pathaoFraudCheck.totalCancelled,
          checkedAt: new Date(doc.pathaoFraudCheck.checkedAt).toISOString(),
        }
      : null,
    courierPartner: doc.courierPartner ?? null,
    courierTrackingId: doc.courierTrackingId ?? null,
    courierConsignmentId: doc.courierConsignmentId ?? null,
    courierStatus: doc.courierStatus ?? null,
    courierSyncedAt: doc.courierSyncedAt ? new Date(doc.courierSyncedAt).toISOString() : null,
    courierCharge: doc.courierCharge ?? null,
    courierReturnCharge: doc.courierReturnCharge ?? null,
    courierZoneTier: doc.courierZoneTier ?? null,
    courierSpeed: doc.courierSpeed ?? null,
    deliveryZone: doc.deliveryZone ?? null,
    callAttempts: doc.callAttempts ?? 0,
    history: (doc.history ?? []).map((h: any) => ({ label: h.label, detail: h.detail, at: new Date(h.at).toISOString(), by: h.by ?? null })),
    returnLocation: doc.returnLocation ?? null,
    fulfillmentWarehouseId: doc.fulfillmentWarehouseId ?? null,
    fulfillmentWarehouseName: doc.fulfillmentWarehouseName ?? null,
    cogsTotal: doc.cogsTotal ?? null,
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
    printedAt: doc.printedAt ? new Date(doc.printedAt).toISOString() : null,
    ...(shouldUseCallClaim(doc) ? resolveActiveClaim(doc) : { claimedBy: null, claimedAt: null }),
  };
}

function inventoryLevelDto(doc: any) {
  return {
    id: doc._id.toString(),
    productId: doc.productId ?? null,
    variantId: doc.variantId ?? null,
    sku: doc.sku ?? null,
    productTitle: doc.productTitle ?? null,
    productImage: doc.productImage ?? null,
    variantLabel: doc.variantLabel ?? null,
    warehouseId: doc.warehouseId,
    warehouseName: doc.warehouseName,
    bin: doc.bin,
    onHand: doc.onHand ?? 0,
    reserved: doc.reserved ?? 0,
    inbound: doc.inbound ?? 0,
    unitCost: doc.unitCost ?? null,
    pendingUnitCost: doc.pendingUnitCost ?? null,
    reorderPoint: doc.reorderPoint ?? null,
    updatedAt: new Date(doc.updatedAt).toISOString(),
    createdAt: new Date(doc.createdAt ?? doc.updatedAt).toISOString(),
  };
}

function isDuplicateKeyError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as any).code === 11000);
}

// Blocking is a customer fact (by phone), not an order field — it has to be checkable *before* a
// future order even exists, at webhook-sync time, so it can't live on any single order document.
async function isCustomerBlocked(tenantId: string, customerPhone: string | null): Promise<boolean> {
  if (!customerPhone) return false;
  const db = getDb();
  const blocked = await db.collection('blockedCustomers').findOne({ tenantId, phone: customerPhone }, { projection: { _id: 1 } });
  return !!blocked;
}

const SEED_FIELDS = {
  holdReason: null,
  cancelReason: null,
  note: null,
  courierPartner: null,
  courierTrackingId: null,
  courierConsignmentId: null,
  courierStatus: null,
  courierSyncedAt: null,
  courierCharge: null,
  courierReturnCharge: null,
  courierSpeed: 'regular' as const,
  deliveryZone: null,
  heldFromStage: null,
  returnLocation: null,
  callAttempts: 0,
  discount: 0,
};

// Once a human has manually set an order's stage (Flag, Hold, Out for Delivery, etc. — concepts
// Shopify/WooCommerce can't tell us about), a later webhook re-sync should not silently clobber
// that judgment call. The one exception is the platform reporting the order as truly cancelled,
// which always wins since that's an objective fact, not a workflow nuance. Every real stage
// transition (synced or manual) is logged to `history` so the drawer can show a real timeline.
export async function upsertShopifyOrder(tenantId: string, storeId: string, order: ShopifyOrderWebhook) {
  const db = getDb();
  const now = new Date();
  const existing = await db.collection('orders').findOne({ tenantId, storeId, externalId: String(order.id) }, { projection: { stageSource: 1, stage: 1, heldFromStage: 1 } });

  const setFields: Record<string, unknown> = {
    number: order.name,
    paymentStatus: mapShopifyPaymentStatus(order),
    paymentMethod: normalizePaymentMethod(order.payment_gateway_names?.[0]),
    subtotal: shopifyOrderSubtotal(order),
    shippingFee: shopifyOrderShippingFee(order),
    total: Number(order.total_price) || 0,
    currency: order.currency,
    tags: (order.tags || '').split(',').map((t) => t.trim()).filter(Boolean),
    customerName: [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(' ') || null,
    customerPhone: order.customer?.phone || order.shipping_address?.phone || null,
    customerEmail: order.customer?.email || null,
    address: shopifyOrderAddress(order),
    lineItems: order.line_items.map((li) => ({
      title: li.title,
      variant: li.variant_title || null,
      quantity: li.quantity,
      price: Number(li.price) || 0,
      sku: li.sku,
      variantId: li.variant_id != null ? String(li.variant_id) : null,
    })),
    createdAt: new Date(order.created_at),
    updatedAt: now,
  };

  let newStage: string = mapShopifyOrderStage(order);
  const canRestage = !existing || existing.stageSource !== 'manual' || order.cancelled_at;
  let autoFlagReason: string | null = null;
  let autoCancelReason: string | null = null;
  if (canRestage && newStage === 'Pending') {
    if (await isCustomerBlocked(tenantId, setFields.customerPhone as string | null)) {
      newStage = 'Cancelled';
      autoCancelReason = 'Blocked customer';
    } else {
      autoFlagReason = await maybeAutoFlagForFraud(tenantId, setFields.customerPhone as string | null, setFields.total as number);
      if (autoFlagReason) newStage = 'Flagged';
    }
  }

  const stageChanging = canRestage && newStage !== existing?.stage;
  if (canRestage) {
    setFields.stage = newStage;
    setFields.stageSource = 'synced';
    setFields.flagReason = autoFlagReason;
    if (autoCancelReason) setFields.cancelReason = 'Blocked customer';
  }

  // $setOnInsert and $push can't both target the same top-level path ('history') in one update —
  // MongoDB rejects the whole operation with a path-conflict error even though only one of them
  // would ever actually apply to a given document (insert vs. an existing doc's stage changing).
  // Only include history in $setOnInsert when this really is a fresh insert.
  const setOnInsert: Record<string, unknown> = {
    tenantId, storeId, externalId: String(order.id), platform: 'shopify', ...SEED_FIELDS,
    courierZoneTier: detectZoneTier((setFields.address as string) ?? ''),
  };
  if (!existing) setOnInsert.history = [{ label: 'Order placed', detail: 'Synced from Shopify', at: new Date(order.created_at) }];

  const update: Record<string, unknown> = { $set: setFields, $setOnInsert: setOnInsert };
  if (existing && stageChanging) {
    update.$push = { history: { label: newStage, detail: autoCancelReason || autoFlagReason || 'Synced from Shopify', at: now } };
  }

  await db.collection('orders').updateOne({ tenantId, storeId, externalId: String(order.id) }, update, { upsert: true });
  if (!existing) {
    void dispatchAppWebhook(tenantId, 'orders/create', { storeId, externalId: String(order.id), number: setFields.number, stage: setFields.stage ?? newStage });
    void checkAndStoreSteadfastFraud(tenantId, { tenantId, storeId, externalId: String(order.id) }, setFields.customerPhone as string | null);
    void checkAndStorePathaoFraud(tenantId, { tenantId, storeId, externalId: String(order.id) }, setFields.customerPhone as string | null);
  }

  // A brand-new order (no `existing`) has no prior inventory state to release — it's as if it
  // arrived from 'none', which correctly reserves stock immediately if a webhook's first sighting
  // of an order already has it past Pending (e.g. a historical backfill, or an order that was
  // already confirmed on the platform before ZetSales ever saw it).
  if (stageChanging) {
    const fromState = existing ? resolveInventoryState(existing.stage, existing.heldFromStage) : 'none';
    const toState = resolveInventoryState(newStage as OrderStage, undefined);
    const { cogsDelta, warehouse } = await applyInventoryStageEffect(tenantId, setFields.lineItems as { sku: string | null; variant: string | null; quantity: number }[], fromState, toState);
    if (cogsDelta !== 0) await db.collection('orders').updateOne({ tenantId, storeId, externalId: String(order.id) }, { $inc: { cogsTotal: cogsDelta } });
    await recordFulfillmentWarehouse({ tenantId, storeId, externalId: String(order.id) }, fromState, warehouse);
  }
}

export async function upsertWooOrder(tenantId: string, storeId: string, order: WooOrderWebhook) {
  const db = getDb();
  const now = new Date();
  const existing = await db.collection('orders').findOne({ tenantId, storeId, externalId: String(order.id) }, { projection: { stageSource: 1, stage: 1, heldFromStage: 1 } });

  // A brand-new order still at an incomplete status never had a successful payment — route it to
  // Abandoned Checkouts instead of the real orders pipeline. Once-tracked orders (existing !== null)
  // are never redirected here, even if a later webhook shows them cancelled — see
  // WOO_INCOMPLETE_STATUSES for why only first-sight matters.
  if (!existing && WOO_INCOMPLETE_STATUSES.includes(order.status as (typeof WOO_INCOMPLETE_STATUSES)[number])) {
    await upsertWooAbandonedCheckout(tenantId, storeId, order);
    return;
  }
  if (!existing) {
    await db.collection('abandonedCheckouts').deleteOne({ tenantId, storeId, externalId: String(order.id) });
  }

  const setFields: Record<string, unknown> = {
    number: order.number,
    paymentStatus: mapWooPaymentStatus(order),
    paymentMethod: normalizePaymentMethod(order.payment_method_title),
    subtotal: wooOrderSubtotal(order),
    shippingFee: wooOrderShippingFee(order),
    total: Number(order.total) || 0,
    currency: order.currency,
    tags: [] as string[],
    customerName: [order.billing?.first_name, order.billing?.last_name].filter(Boolean).join(' ') || null,
    customerPhone: order.billing?.phone || null,
    customerEmail: order.billing?.email || null,
    address: wooOrderAddress(order),
    lineItems: order.line_items.map((li) => ({
      title: li.name,
      variant: null,
      quantity: li.quantity,
      price: li.price,
      sku: li.sku,
      variantId: li.variation_id ? String(li.variation_id) : null,
    })),
    createdAt: new Date(order.date_created_gmt || order.date_created),
    updatedAt: now,
  };

  let newStage: string = mapWooOrderStage(order);
  const canRestage = !existing || existing.stageSource !== 'manual' || order.status === 'cancelled';
  let autoFlagReason: string | null = null;
  let autoCancelReason: string | null = null;
  if (canRestage && newStage === 'Pending') {
    if (await isCustomerBlocked(tenantId, setFields.customerPhone as string | null)) {
      newStage = 'Cancelled';
      autoCancelReason = 'Blocked customer';
    } else {
      autoFlagReason = await maybeAutoFlagForFraud(tenantId, setFields.customerPhone as string | null, setFields.total as number);
      if (autoFlagReason) newStage = 'Flagged';
    }
  }

  const stageChanging = canRestage && newStage !== existing?.stage;
  if (canRestage) {
    setFields.stage = newStage;
    setFields.stageSource = 'synced';
    setFields.flagReason = autoFlagReason;
    if (autoCancelReason) setFields.cancelReason = 'Blocked customer';
  }

  // See the identical comment in upsertShopifyOrder above — $setOnInsert and $push can't both
  // target 'history' in one update without MongoDB rejecting it as a path conflict.
  const setOnInsert: Record<string, unknown> = {
    tenantId, storeId, externalId: String(order.id), platform: 'woocommerce', ...SEED_FIELDS,
    courierZoneTier: detectZoneTier((setFields.address as string) ?? ''),
  };
  if (!existing) setOnInsert.history = [{ label: 'Order placed', detail: 'Synced from WooCommerce', at: new Date(order.date_created_gmt || order.date_created) }];

  const update: Record<string, unknown> = { $set: setFields, $setOnInsert: setOnInsert };
  if (existing && stageChanging) {
    update.$push = { history: { label: newStage, detail: autoCancelReason || autoFlagReason || 'Synced from WooCommerce', at: now } };
  }

  await db.collection('orders').updateOne({ tenantId, storeId, externalId: String(order.id) }, update, { upsert: true });
  if (!existing) {
    void dispatchAppWebhook(tenantId, 'orders/create', { storeId, externalId: String(order.id), number: setFields.number, stage: setFields.stage ?? newStage });
    void checkAndStoreSteadfastFraud(tenantId, { tenantId, storeId, externalId: String(order.id) }, setFields.customerPhone as string | null);
    void checkAndStorePathaoFraud(tenantId, { tenantId, storeId, externalId: String(order.id) }, setFields.customerPhone as string | null);
  }

  if (stageChanging) {
    const fromState = existing ? resolveInventoryState(existing.stage, existing.heldFromStage) : 'none';
    const toState = resolveInventoryState(newStage as OrderStage, undefined);
    const { cogsDelta, warehouse } = await applyInventoryStageEffect(tenantId, setFields.lineItems as { sku: string | null; variant: string | null; quantity: number }[], fromState, toState);
    if (cogsDelta !== 0) await db.collection('orders').updateOne({ tenantId, storeId, externalId: String(order.id) }, { $inc: { cogsTotal: cogsDelta } });
    await recordFulfillmentWarehouse({ tenantId, storeId, externalId: String(order.id) }, fromState, warehouse);
  }
}

// Mirrors upsertShopifyOrder/upsertWooOrder for zetsite's orders/create webhook — the full order
// payload arrives in one shot (zetsite has no separate "checkout" object and no gateway concept),
// so unlike Woo there's no incomplete-checkout branch to route elsewhere.
//
// Unlike those two, an order that's already here is left alone: zetsite orders can't be edited
// after they're placed and zetsales owns everything that happens next, so a second arrival (a
// retried webhook, a re-import) has nothing new to say and must not undo what staff changed. The
// exception is an order still waiting that was synced before full line items came through.
export async function upsertZetSiteOrder(tenantId: string, storeId: string, order: ZetSiteOrderWebhook) {
  const db = getDb();
  const now = new Date();
  const existing = await db.collection('orders').findOne({ tenantId, storeId, externalId: order.id }, { projection: { stageSource: 1, stage: 1, heldFromStage: 1, zetsiteItems: 1 } });
  if (existing && (existing.zetsiteItems || existing.stageSource !== 'synced' || existing.stage !== 'Pending')) return;

  const setFields: Record<string, unknown> = {
    number: order.id.slice(-8).toUpperCase(),
    paymentStatus: mapZetSitePaymentStatus(),
    paymentMethod: 'Cash on Delivery' as const,
    subtotal: order.subtotal,
    shippingFee: order.shippingCost,
    total: order.total,
    currency: 'BDT',
    tags: [] as string[],
    customerName: order.customer?.name || null,
    customerPhone: order.customer?.phone || null,
    customerEmail: order.customer?.email || null,
    customerNote: order.note || null,
    address: zetSiteOrderAddress(order),
    lineItems: zetSiteOrderLineItems(order),
    zetsiteItems: true,
    createdAt: new Date(order.createdAt),
    updatedAt: now,
  };

  let newStage: string = mapZetSiteOrderStage(order.status);
  const canRestage = !existing || existing.stageSource !== 'manual' || order.status === 'cancelled';
  let autoFlagReason: string | null = null;
  let autoCancelReason: string | null = null;
  if (canRestage && newStage === 'Pending') {
    if (await isCustomerBlocked(tenantId, setFields.customerPhone as string | null)) {
      newStage = 'Cancelled';
      autoCancelReason = 'Blocked customer';
    } else {
      autoFlagReason = await maybeAutoFlagForFraud(tenantId, setFields.customerPhone as string | null, setFields.total as number);
      if (autoFlagReason) newStage = 'Flagged';
    }
  }

  const stageChanging = canRestage && newStage !== existing?.stage;
  if (canRestage) {
    setFields.stage = newStage;
    setFields.stageSource = 'synced';
    setFields.flagReason = autoFlagReason;
    if (autoCancelReason) setFields.cancelReason = 'Blocked customer';
  }

  const setOnInsert: Record<string, unknown> = {
    tenantId, storeId, externalId: order.id, platform: 'zetsite', ...SEED_FIELDS,
    courierZoneTier: detectZoneTier((setFields.address as string) ?? ''),
  };
  if (!existing) setOnInsert.history = [{ label: 'Order placed', detail: 'Synced from ZetSite', at: new Date(order.createdAt) }];

  const update: Record<string, unknown> = { $set: setFields, $setOnInsert: setOnInsert };
  if (existing && stageChanging) {
    update.$push = { history: { label: newStage, detail: autoCancelReason || autoFlagReason || 'Synced from ZetSite', at: now } };
  }

  await db.collection('orders').updateOne({ tenantId, storeId, externalId: order.id }, update, { upsert: true });
  if (!existing) {
    void dispatchAppWebhook(tenantId, 'orders/create', { storeId, externalId: order.id, number: setFields.number, stage: setFields.stage ?? newStage });
    void checkAndStoreSteadfastFraud(tenantId, { tenantId, storeId, externalId: order.id }, setFields.customerPhone as string | null);
    void checkAndStorePathaoFraud(tenantId, { tenantId, storeId, externalId: order.id }, setFields.customerPhone as string | null);
  }

  if (stageChanging) {
    const fromState = existing ? resolveInventoryState(existing.stage, existing.heldFromStage) : 'none';
    const toState = resolveInventoryState(newStage as OrderStage, undefined);
    const { cogsDelta, warehouse } = await applyInventoryStageEffect(tenantId, setFields.lineItems as { sku: string | null; variant: string | null; quantity: number }[], fromState, toState);
    if (cogsDelta !== 0) await db.collection('orders').updateOne({ tenantId, storeId, externalId: order.id }, { $inc: { cogsTotal: cogsDelta } });
    await recordFulfillmentWarehouse({ tenantId, storeId, externalId: order.id }, fromState, warehouse);
  }
}

// zetsite's orders/updated webhook only carries {id, status} (see integrationRoutes.ts's PATCH
// .../orders/:id/status on zetsite's side) — not a full order snapshot — so this restages an
// already-synced order in place rather than reusing upsertZetSiteOrder's full-document upsert. A
// status update for an order zetsale hasn't seen yet (orders/create raced behind it, or predates
// this integration) is dropped rather than half-created from a bare status, same as how a courier
// status update can't materialize an order that was never placed.
export async function applyZetSiteOrderStatusUpdate(tenantId: string, storeId: string, externalId: string, status: string) {
  const db = getDb();
  const current = await db.collection('orders').findOne({ tenantId, storeId, externalId });
  if (!current) return;

  // zetsite only has four statuses. If the order's stage here already amounts to the one it sent
  // (Delivered is "shipped" over there), restaging would move the order backwards.
  if (mapZetSalesStageToZetSiteStatus(current.stage) === status) return;

  const newStage = mapZetSiteOrderStage(status as ZetSiteOrderStatus);
  const canRestage = current.stageSource === 'synced' || status === 'cancelled';
  if (!canRestage || newStage === current.stage) return;

  const now = new Date();
  const update: Record<string, unknown> = {
    $set: { stage: newStage, stageSource: 'synced', updatedAt: now },
    $push: { history: { label: newStage, detail: 'Synced from ZetSite', at: now } },
  };
  await db.collection('orders').updateOne({ _id: current._id }, update);

  const fromState = resolveInventoryState(current.stage, current.heldFromStage);
  const toState = resolveInventoryState(newStage, undefined);
  const { cogsDelta, warehouse } = await applyInventoryStageEffect(tenantId, current.lineItems, fromState, toState);
  if (cogsDelta !== 0) await db.collection('orders').updateOne({ _id: current._id }, { $inc: { cogsTotal: cogsDelta } });
  await recordFulfillmentWarehouse({ _id: current._id, tenantId }, fromState, warehouse);
}

// Backfills historical orders (everything placed before the webhook subscription existed) via
// the same live-progress SSE pattern as product import — a store can easily have thousands of
// past orders, so the UI needs a real "N of Total" counter rather than a blind spinner.
export async function importStoreOrdersStream(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const store = await db.collection('stores').findOne({ _id: new ObjectId(req.params.storeId), tenantId: req.user!.tenantId });
  if (!store) {
    res.status(404).json({ success: false, message: 'Store not found' });
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);

  let cancelled = false;
  req.on('close', () => {
    cancelled = true;
  });

  const storeId = store._id.toString();
  let imported = 0;

  try {
    if (store.platform === 'shopify') {
      const accessToken = await getValidShopifyAccessToken(store);
      const total = await fetchShopifyOrderCount(store.shopDomain, accessToken);
      send({ type: 'start', total });

      let pageInfo: string | null | undefined;
      do {
        const { orders, nextPageInfo } = await fetchShopifyOrders(store.shopDomain, accessToken, pageInfo || undefined);
        for (const o of orders) {
          if (cancelled) break;
          await upsertShopifyOrder(store.tenantId, storeId, o);
          imported += 1;
          send({ type: 'progress', imported, total, title: o.name });
        }
        pageInfo = cancelled ? null : nextPageInfo;
      } while (pageInfo && imported < 20_000);
    } else if (store.platform === 'zetsite') {
      const accessToken = decryptSecret(store.credentials.accessToken);
      let page = 1;
      let total: number | null = null;
      let hasMore = true;

      while (!cancelled && hasMore && imported < 20_000) {
        const result = await fetchZetSiteOrders(accessToken, page);
        if (total === null) {
          total = result.total;
          send({ type: 'start', total });
        }
        for (const o of result.orders) {
          if (cancelled) break;
          await upsertZetSiteOrder(store.tenantId, storeId, o);
          imported += 1;
          send({ type: 'progress', imported, total, title: o.items?.[0]?.title || o.variantLabel || o.id });
        }
        hasMore = result.hasMore;
        page += 1;
      }
    } else {
      const consumerKey = decryptSecret(store.credentials.consumerKey);
      const consumerSecret = decryptSecret(store.credentials.consumerSecret);
      let page = 1;
      let total: number | null = null;
      let batchLength = 0;

      do {
        const result = await fetchWooOrders(store.shopDomain, consumerKey, consumerSecret, page);
        batchLength = result.orders.length;
        if (total === null) {
          total = result.total;
          send({ type: 'start', total: total ?? batchLength });
        }
        for (const o of result.orders) {
          if (cancelled) break;
          await upsertWooOrder(store.tenantId, storeId, o);
          imported += 1;
          send({ type: 'progress', imported, total: total ?? imported, title: o.number });
        }
        page += 1;
      } while (!cancelled && batchLength === 50 && imported < 20_000);
    }

    if (cancelled) return;

    const orderCount = await db.collection('orders').countDocuments({ tenantId: store.tenantId, storeId });
    send({ type: 'done', imported, orderCount });
  } catch (err) {
    send({ type: 'error', message: `Import failed: ${(err as Error).message}` });
  } finally {
    res.end();
  }
}

const SORT_FIELD_MAP: Record<string, string> = {
  number: 'number',
  date: 'createdAt',
  updated: 'updatedAt',
  total: 'total',
};

// Tabs are compound filters a plain stage/paymentStatus dropdown can't express on its own (e.g.
// "COD due" spans several active stages but excludes cancelled/returned ones). Shared between
// listOrders and getOrderStats so the tab counts always match what clicking the tab actually shows.
export const TAB_KEYS = ['all', 'priority', 'pending', 'confirmed', 'processing', 'courierBooked', 'shipped', 'returning', 'delivered', 'codDue', 'hold', 'cancelled'] as const;
export type TabKey = (typeof TAB_KEYS)[number];

function tabMatch(tab: string | undefined): Record<string, unknown> {
  switch (tab) {
    // Orders that need an outbound call right now, for three unrelated reasons: a reschedule the
    // customer asked for has come due, a not-yet-confirmed cart has enough distinct SKUs that it's
    // worth calling before they lose interest, or someone manually flagged it (a reason the system
    // can't see — a DM asking for a callback, a VIP customer, a hunch). Wrapped in `$and` (not a
    // second top-level `$or`) because `search` below also sets `match.$or` for its own purposes —
    // sharing that key would silently replace one filter with the other instead of combining them.
    // The manual flag excludes terminal stages defensively, even though `isPriorityCall` already
    // auto-clears on every stage change — a courier-webhook stage write bypasses that clearing path.
    case 'priority':
      return {
        $and: [
          {
            $or: [
              { stage: 'On Hold', rescheduledFor: { $ne: null, $lte: new Date() } },
              { stage: { $in: ['Pending', 'Flagged'] }, $expr: { $gte: [{ $size: { $setUnion: ['$lineItems.sku'] } }, 3] } },
              { isPriorityCall: true, stage: { $nin: ['Delivered', 'Partial Delivered', 'Returned', 'Cancelled'] } },
            ],
          },
        ],
      };
    case 'pending':
      return { stage: { $in: ['Pending', 'Flagged'] } };
    case 'confirmed':
      return { stage: 'Confirmed' };
    case 'processing':
      return { stage: 'Processing' };
    case 'courierBooked':
      return { stage: 'Ready for Pickup', handoverId: null };
    case 'shipped':
      // "In transit" — handed to the courier already (Shipped) or moving per the courier's own
      // webhook (Out for Delivery). Ready for Pickup orders haven't left the warehouse yet, so
      // they stay out of this tab and show under courierBooked instead.
      return { stage: { $in: ['Shipped', 'Out for Delivery'] } };
    case 'returning':
      return { stage: { $in: ['RTO Initiated', 'QC Pending'] } };
    case 'delivered':
      return { stage: { $in: ['Delivered', 'Partial Delivered'] } };
    case 'codDue':
      return { paymentStatus: 'COD Pending', stage: { $nin: ['Cancelled', 'Returned'] } };
    case 'hold':
      return { stage: 'On Hold' };
    case 'cancelled':
      return { stage: { $in: ['Cancelled', 'Returned'] } };
    default:
      return {};
  }
}

// Order line items never carry an image (Shopify/WooCommerce order webhooks don't include one) —
// but we already sync a product catalog with images separately, keyed by the same SKU. Matching
// on SKU within each order's own store lets the table show a real product thumbnail instead of a
// fabricated one, for the common case where the SKU still resolves to a synced product. Falls back
// to matching by title when a line item has no SKU — some WooCommerce products are never given one
// (the SKU field is optional there), and an empty SKU can never look up an image by definition.
//
// Prefers each variant's OWN synced image (productMapper.ts maps Shopify's variant.image_id /
// WooCommerce's variant.image straight onto variants[].image) over the product's shared gallery
// photo — a product with color/style variants often has a distinct photo per variant and an empty
// (or generic) top-level gallery, so matching only on the product-level image showed no thumbnail
// at all for those, even though the exact variant ordered has a perfectly good photo on file.
//
// Highest-priority match is li.variantId — the platform's own variant/variation id (Shopify
// variant_id, WooCommerce variation_id; upsertShopifyOrder/upsertWooOrder capture it straight off
// the order webhook), matched against product.variants[].id (the same id productMapper.ts stores
// for every synced variant). This is exact and unambiguous even when the line item has no SKU at
// all, unlike the title fallback below which can only resolve to the product's single top-level
// image, not any specific variant's.
//
// CSV-imported orders (csvOrderImportController.ts) live under a dedicated "CSV Import" pseudo-store
// that never has its own product catalog — the SKUs on those orders belong to a real Shopify/
// WooCommerce store elsewhere in the tenant (that's the whole point: backfilling historical orders
// against products already synced from the real store). previewCsvOrderImport already matches SKUs
// tenant-wide for this exact reason. So store-scoped matching is tried first (keeps correctness when
// two genuine stores in the same tenant happen to reuse a SKU/variant id), falling back to a
// tenant-wide match when the order's own store has no product catalog to match against.
async function attachLineItemImages(db: ReturnType<typeof getDb>, tenantId: string, orders: any[]) {
  const hasLineItems = orders.some((o) => (o.lineItems ?? []).length > 0);
  if (!hasLineItems) return;

  // Scoped to only the products this page's line items could possibly resolve to (by variantId,
  // sku, or title — the same three signals matched below), instead of the tenant's entire product
  // catalog. Preserves the "any store, not just this order's store" fallback matching below exactly
  // as before — this only narrows which product documents get fetched, not how they're matched.
  const variantIds = [...new Set(orders.flatMap((o) => (o.lineItems ?? []).map((li: any) => li.variantId).filter((v: unknown) => v != null)))];
  const skus = [...new Set(orders.flatMap((o) => (o.lineItems ?? []).map((li: any) => li.sku).filter(Boolean)))];
  const titles = [...new Set(orders.flatMap((o) => (o.lineItems ?? []).map((li: any) => (li.title ? String(li.title).trim() : null)).filter(Boolean)))];

  const orConditions: Record<string, unknown>[] = [];
  if (variantIds.length > 0) orConditions.push({ 'variants.id': { $in: variantIds } });
  if (skus.length > 0) orConditions.push({ 'variants.sku': { $in: skus } });
  if (titles.length > 0) orConditions.push({ title: { $in: titles } });
  if (orConditions.length === 0) return;

  const products = await db
    .collection('products')
    .find({ tenantId, $or: orConditions })
    .collation({ locale: 'en', strength: 2 })
    .project({ storeId: 1, title: 1, image: 1, 'variants.id': 1, 'variants.sku': 1, 'variants.image': 1 })
    .toArray();

  const imageByVariantIdKey = new Map<string, string>();
  const imageBySkuKey = new Map<string, string>();
  const imageByTitleKey = new Map<string, string>();
  const imageByVariantIdTenantWide = new Map<string, string>();
  const imageBySkuTenantWide = new Map<string, string>();
  const imageByTitleTenantWide = new Map<string, string>();
  for (const p of products) {
    for (const v of p.variants ?? []) {
      const image = v.image ?? p.image;
      if (!image) continue;
      if (v.id != null) {
        imageByVariantIdKey.set(`${p.storeId}::${v.id}`, image);
        if (!imageByVariantIdTenantWide.has(v.id)) imageByVariantIdTenantWide.set(v.id, image);
      }
      if (v.sku) {
        imageBySkuKey.set(`${p.storeId}::${v.sku}`, image);
        if (!imageBySkuTenantWide.has(v.sku)) imageBySkuTenantWide.set(v.sku, image);
      }
    }
    if (p.title && p.image) {
      const titleKey = p.title.trim().toLowerCase();
      imageByTitleKey.set(`${p.storeId}::${titleKey}`, p.image);
      if (!imageByTitleTenantWide.has(titleKey)) imageByTitleTenantWide.set(titleKey, p.image);
    }
  }

  for (const order of orders) {
    for (const li of order.lineItems ?? []) {
      const titleKey = li.title ? String(li.title).trim().toLowerCase() : undefined;
      const byVariantId = li.variantId ? imageByVariantIdKey.get(`${order.storeId}::${li.variantId}`) : undefined;
      const bySku = li.sku ? imageBySkuKey.get(`${order.storeId}::${li.sku}`) : undefined;
      const byTitle = titleKey ? imageByTitleKey.get(`${order.storeId}::${titleKey}`) : undefined;
      const byVariantIdTenantWide = li.variantId ? imageByVariantIdTenantWide.get(li.variantId) : undefined;
      const bySkuTenantWide = li.sku ? imageBySkuTenantWide.get(li.sku) : undefined;
      const byTitleTenantWide = titleKey ? imageByTitleTenantWide.get(titleKey) : undefined;
      li.image = byVariantId ?? bySku ?? byTitle ?? byVariantIdTenantWide ?? bySkuTenantWide ?? byTitleTenantWide ?? null;
    }
  }
}

// `isCustomerBlocked` isn't stored on the order — it's derived from a lookup against the tenant's
// blocklist, keyed by phone. One query for the whole page/response instead of one per order.
async function attachBlockedFlags(db: ReturnType<typeof getDb>, tenantId: string, orders: OrderDTO[]) {
  const phones = [...new Set(orders.map((o) => o.customerPhone).filter((p): p is string => !!p))];
  if (phones.length === 0) return;

  const blocked = await db.collection('blockedCustomers').find({ tenantId, phone: { $in: phones } }).project({ phone: 1 }).toArray();
  const blockedPhones = new Set(blocked.map((b) => b.phone));
  for (const order of orders) {
    if (order.customerPhone && blockedPhones.has(order.customerPhone)) order.isCustomerBlocked = true;
  }
}

// "Returning" means this phone has more than one order total (all-time, tenant-scoped) — counted
// across every order for the phone, not just the current page, same one-query-for-the-whole-
// response shape as attachBlockedFlags above.
async function attachReturningFlags(db: ReturnType<typeof getDb>, tenantId: string, orders: OrderDTO[]) {
  const phones = [...new Set(orders.map((o) => o.customerPhone).filter((p): p is string => !!p))];
  if (phones.length === 0) return;

  const counts = await db
    .collection('orders')
    .aggregate([{ $match: { tenantId, customerPhone: { $in: phones } } }, { $group: { _id: '$customerPhone', count: { $sum: 1 } } }])
    .toArray();
  const countByPhone = new Map(counts.map((c) => [c._id as string, c.count as number]));
  for (const order of orders) {
    if (order.customerPhone) order.isReturningCustomer = (countByPhone.get(order.customerPhone) ?? 0) > 1;
  }
}

// Batched version for list rows — one query (or two) for the whole page instead of one lookup per
// row. Prefers real Steadfast/Pathao ground truth from courierFraudHistory when a record exists
// for the phone (same preference order as the drawer's ZetSales Network scope), falling back to
// pooling ZetSales' own network-wide order-stage history (same ≥2-resolved-orders threshold as
// computeOrderRisk) only for phones with no courier history yet. Unlike computeOrderRisk the
// order-fallback path doesn't exclude the current order from its own phone's count; with a real
// history that one extra order doesn't change the threshold outcome, an accepted simplification
// for row display. No-ops entirely unless ZetSales Fraud Checker is installed for this
// tenant. Generic over any row shape carrying these three fields (not just OrderDTO) — reused as-is
// for Abandoned Checkouts rows, since a phone's delivery track record is equally relevant there.
export async function attachRiskLabels<T extends { customerPhone: string | null; riskLabel: RiskLabel | null; riskSuccessRate: number | null }>(
  db: ReturnType<typeof getDb>,
  tenantId: string,
  orders: T[]
) {
  if (!(await isFraudCheckerInstalled(tenantId))) return;
  const phones = [...new Set(orders.map((o) => o.customerPhone).filter((p): p is string => !!p))];
  if (phones.length === 0) return;

  const normalizedByPhone = new Map<string, string>();
  const normalizedPhones: string[] = [];
  for (const phone of phones) {
    const normalized = normalizeBdPhone(phone);
    if (normalized) {
      normalizedByPhone.set(phone, normalized);
      normalizedPhones.push(normalized);
    }
  }
  const historyDocs = normalizedPhones.length
    ? await db.collection('courierFraudHistory').find({ phone: { $in: normalizedPhones } }).toArray()
    : [];
  const historyByNormalizedPhone = new Map(historyDocs.map((h) => [h.phone as string, h]));

  const phonesNeedingOrderFallback = phones.filter((p) => {
    const normalized = normalizedByPhone.get(p);
    const history = normalized ? historyByNormalizedPhone.get(normalized) : undefined;
    return !history?.steadfast && !history?.pathao;
  });
  // Keyed by normalized phone, not the raw string on either side — `orders.customerPhone` is NOT
  // consistently stored canonical in real data (confirmed live: the same tenant's orders mix
  // 01XXXXXXXXX, 8801XXXXXXXXX, and +8801XXXXXXXXX for different orders), and the *input* rows here
  // (an order or an abandoned checkout) are just as inconsistent. Matching on the raw stored string
  // silently missed real history across the board — normalizing only the search side wasn't enough,
  // since the stored side needed the same treatment. Computed in the aggregation itself (via
  // $addFields) rather than requiring a data migration to rewrite every stored phone.
  const orderStatsByPhone = new Map<string, { delivered: number; failed: number }>();
  const normalizedFallbackPhones = [
    ...new Set(phonesNeedingOrderFallback.map((p) => normalizedByPhone.get(p)).filter((p): p is string => !!p)),
  ];
  if (normalizedFallbackPhones.length > 0) {
    const digitsExpr = {
      $replaceAll: {
        input: { $replaceAll: { input: { $replaceAll: { input: { $ifNull: ['$customerPhone', ''] }, find: '+', replacement: '' } }, find: '-', replacement: '' } },
        find: ' ',
        replacement: '',
      },
    };
    const normalizedPhoneExpr = {
      $switch: {
        branches: [
          { case: { $and: [{ $eq: [{ $strLenCP: digitsExpr }, 11] }, { $eq: [{ $substrCP: [digitsExpr, 0, 2] }, '01'] }] }, then: digitsExpr },
          {
            case: { $and: [{ $eq: [{ $strLenCP: digitsExpr }, 13] }, { $eq: [{ $substrCP: [digitsExpr, 0, 3] }, '880'] }] },
            then: { $concat: ['0', { $substrCP: [digitsExpr, 3, 10] }] },
          },
        ],
        default: null,
      },
    };
    const rows = await db
      .collection('orders')
      .aggregate([
        { $match: { customerPhone: { $ne: null } } },
        { $addFields: { normalizedCustomerPhone: normalizedPhoneExpr } },
        { $match: { normalizedCustomerPhone: { $in: normalizedFallbackPhones } } },
        {
          $group: {
            _id: '$normalizedCustomerPhone',
            delivered: { $sum: { $cond: [{ $in: ['$stage', ['Delivered', 'Partial Delivered']] }, 1, 0] } },
            failed: { $sum: { $cond: [{ $in: ['$stage', ['Cancelled', 'Returned']] }, 1, 0] } },
          },
        },
      ])
      .toArray();
    for (const r of rows) orderStatsByPhone.set(r._id as string, { delivered: r.delivered as number, failed: r.failed as number });
  }

  for (const order of orders) {
    if (!order.customerPhone) continue;
    const normalized = normalizedByPhone.get(order.customerPhone);
    const history = normalized ? historyByNormalizedPhone.get(normalized) : undefined;

    let delivered: number;
    let failed: number;
    if (history?.steadfast || history?.pathao) {
      delivered = (history.steadfast?.totalDelivered ?? 0) + (history.pathao?.totalDelivered ?? 0);
      failed = (history.steadfast?.totalCancelled ?? 0) + (history.pathao?.totalCancelled ?? 0);
    } else {
      const stats = normalized ? orderStatsByPhone.get(normalized) : undefined;
      if (!stats) continue;
      delivered = stats.delivered;
      failed = stats.failed;
    }

    const resolved = delivered + failed;
    if (resolved < 2) continue;
    const successRate = Math.round((delivered / resolved) * 100);
    let label: RiskLabel = 'Normal';
    if (successRate >= 70) label = 'Trusted';
    else if (successRate < 40) label = 'Risky';
    order.riskLabel = label;
    order.riskSuccessRate = successRate;
  }
}

// Batched version of findPossibleDuplicates for list rows — one aggregation for the whole page
// instead of one query per row. Same rule as the live per-order check: same customerPhone, same
// Asia/Dhaka calendar day, excluding Cancelled/Returned stages (a duplicate already resolved one
// way or another isn't a decision staff still need to make on this order).
async function attachDuplicateFlags(db: ReturnType<typeof getDb>, tenantId: string, orders: OrderDTO[]) {
  const candidates = orders.filter((o) => o.customerPhone && o.stage !== 'Cancelled' && o.stage !== 'Returned');
  const phones = [...new Set(candidates.map((o) => o.customerPhone as string))];
  if (phones.length === 0) return;

  const rows = await db
    .collection('orders')
    .aggregate([
      { $match: { tenantId, customerPhone: { $in: phones }, stage: { $nin: ['Cancelled', 'Returned'] } } },
      { $addFields: { dhakaDay: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Dhaka' } } } },
      { $group: { _id: { phone: '$customerPhone', day: '$dhakaDay' }, count: { $sum: 1 } } },
    ])
    .toArray();
  const countByKey = new Map(rows.map((r) => [`${r._id.phone}|${r._id.day}`, r.count as number]));

  for (const order of candidates) {
    const day = dhakaDayKey(new Date(order.createdAt));
    order.hasPossibleDuplicate = (countByKey.get(`${order.customerPhone}|${day}`) ?? 0) > 1;
  }
}

// Fire-and-forget: checks Steadfast's own dashboard fraud-check for this order's phone number and
// caches the result on the order document, so by the time anyone opens it in the drawer it's
// already there. The random delay means this doesn't fire on an obviously fixed, bot-like cadence
// relative to order creation, even though it starts the moment the order exists. `orderFilter` is
// whatever uniquely identifies the order document (an _id for manually created orders, or the
// tenantId/storeId/externalId triple for synced orders whose insertedId isn't read back).
async function checkAndStoreSteadfastFraud(tenantId: string, orderFilter: Record<string, unknown>, customerPhone: string | null) {
  if (!customerPhone) return;
  if (!(await isFraudCheckerInstalled(tenantId))) return;
  await new Promise((resolve) => setTimeout(resolve, 300 + Math.random() * 1200));
  const result = await getSteadfastFraudCheck(customerPhone);
  if (!result) return;
  await getDb()
    .collection('orders')
    .updateOne(orderFilter, { $set: { steadfastFraudCheck: { ...result, checkedAt: new Date() } } });
  void recordCourierFraudHistory(customerPhone, 'steadfast', result);
}

// Same as checkAndStoreSteadfastFraud, for Pathao's own dashboard fraud-check (see
// pathaoFraudClient.ts) — a separate call with its own independent randomized delay, not chained
// after the Steadfast one, so a slow/failing courier never delays the other.
async function checkAndStorePathaoFraud(tenantId: string, orderFilter: Record<string, unknown>, customerPhone: string | null) {
  if (!customerPhone) return;
  if (!(await isFraudCheckerInstalled(tenantId))) return;
  await new Promise((resolve) => setTimeout(resolve, 300 + Math.random() * 1200));
  const result = await getPathaoFraudCheck(customerPhone);
  if (!result) return;
  await getDb()
    .collection('orders')
    .updateOne(orderFilter, { $set: { pathaoFraudCheck: { ...result, checkedAt: new Date() } } });
  void recordCourierFraudHistory(customerPhone, 'pathao', result);
}

// Shared by listOrders' stockStatus filter and getOrderStats' restockedReadyCount — same
// best-stocked-location-per-SKU computation both need to agree with what the row badge/tag shows,
// factored out once rather than drifting between two copies.
// `skus`, when given, scopes the fetch to only the SKUs the caller actually needs a free-stock
// answer for — callers only ever look up SKUs that appear on a specific, already-known set of
// orders' line items, so pulling every other SKU in the tenant's (potentially huge) inventory
// table was pure waste. Omit it only for a caller that genuinely needs the full tenant map.
async function computeFreeBySku(db: ReturnType<typeof getDb>, tenantId: string, skus?: string[]): Promise<Map<string, number>> {
  const match: Record<string, unknown> = { tenantId };
  if (skus) match.sku = { $in: skus };
  const levels = await db.collection('inventoryLevels').find(match, { projection: { sku: 1, onHand: 1, reserved: 1 } }).toArray();
  const freeBySku = new Map<string, number>();
  for (const level of levels) {
    if (!level.sku) continue;
    const free = Math.max(0, (level.onHand ?? 0) - (level.reserved ?? 0));
    const prev = freeBySku.get(level.sku);
    if (prev === undefined || free > prev) freeBySku.set(level.sku, free);
  }
  return freeBySku;
}

function orderHasShortfall(lineItems: { sku: string | null; quantity: number }[], freeBySku: Map<string, number>): boolean {
  return lineItems.some((item) => {
    if (!item.sku) return false;
    const free = freeBySku.get(item.sku);
    return free !== undefined && free < item.quantity;
  });
}

function restockedCandidateExpr() {
  return {
    $or: [
      { wasShortOfStock: true },
      { splitFromOrderId: { $nin: [null, ''] } },
    ],
  };
}

function addRestockedCandidateFilter(match: Record<string, unknown>) {
  match.$and = [...((match.$and as Record<string, unknown>[] | undefined) ?? []), restockedCandidateExpr()];
}

export async function listOrders(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;

  const match: Record<string, unknown> = { tenantId, ...tabMatch(req.query.tab as string | undefined) };
  if (typeof req.query.storeId === 'string' && req.query.storeId !== 'all') match.storeId = req.query.storeId;
  if (typeof req.query.paymentStatus === 'string' && req.query.paymentStatus !== 'all') match.paymentStatus = req.query.paymentStatus;
  if (typeof req.query.holdReason === 'string' && req.query.holdReason !== 'all') match.holdReason = req.query.holdReason;
  if (typeof req.query.cancelReason === 'string' && req.query.cancelReason !== 'all') match.cancelReason = req.query.cancelReason;

  if (typeof req.query.dateFrom === 'string' || typeof req.query.dateTo === 'string') {
    const range: Record<string, Date> = {};
    if (typeof req.query.dateFrom === 'string') range.$gte = new Date(req.query.dateFrom);
    if (typeof req.query.dateTo === 'string') range.$lte = new Date(req.query.dateTo);
    match.createdAt = range;
  }

  if (typeof req.query.amountMin === 'string' || typeof req.query.amountMax === 'string') {
    const range: Record<string, number> = {};
    if (typeof req.query.amountMin === 'string' && req.query.amountMin.trim()) range.$gte = Number(req.query.amountMin);
    if (typeof req.query.amountMax === 'string' && req.query.amountMax.trim()) range.$lte = Number(req.query.amountMax);
    if (Object.keys(range).length > 0) match.total = range;
  }

  if (typeof req.query.callAttemptsMin === 'string' && req.query.callAttemptsMin.trim()) {
    match.callAttempts = { $gte: Number(req.query.callAttemptsMin) };
  }

  if (typeof req.query.courierPartner === 'string' && req.query.courierPartner.trim()) {
    const escaped = req.query.courierPartner.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    match.courierPartner = new RegExp(escaped, 'i');
  } else if (req.query.hasCourierPartner === 'true') {
    match.courierPartner = { $ne: null };
  }

  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  if (search) {
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(escaped, 'i');
    match.$or = [{ number: re }, { invoiceNo: re }, { courierConsignmentId: re }, { courierTrackingId: re }, { customerName: re }, { customerPhone: re }];
  }

  // "Ready to pack" / "short on stock" — same free-stock-by-SKU computation the frontend badge
  // already uses (best-stocked location per SKU, untracked SKU always reads as ready), not the
  // stricter per-variant `resolveLineItemStock` the confirm/pack gates use — this has to agree with
  // what staff already see on each row, or the filter would silently disagree with the badge.
  // Pagination has to stay correct across the whole matching set, not just the current page, so
  // this narrows `match._id` up front rather than filtering after the fact.
  const stockStatus = typeof req.query.stockStatus === 'string' ? req.query.stockStatus : 'all';
  if (stockStatus === 'ready' || stockStatus === 'short') {
    const candidates = await db.collection('orders').find(match, { projection: { lineItems: 1 } }).toArray();
    const candidateSkus = [...new Set(candidates.flatMap((o) => (o.lineItems ?? []).map((li: { sku: string | null }) => li.sku).filter((s: string | null): s is string => !!s)))];
    const freeBySku = await computeFreeBySku(db, tenantId, candidateSkus);
    const matchedIds = candidates
      .filter((o) => {
        const hasShortfall = orderHasShortfall(o.lineItems ?? [], freeBySku);
        return stockStatus === 'short' ? hasShortfall : !hasShortfall;
      })
      .map((o) => o._id);
    match._id = { $in: matchedIds };
  }

  // "Restocked only" — narrows an already-"ready to pack" list down to orders that were confirmed
  // while short of stock (wasShortOfStock, set by applyOutOfStockPolicy) and have since become
  // packable, i.e. the subset actually worth a "your order is back in stock" customer call. Only
  // meaningful alongside stockStatus=ready — a restocked order that's still short belongs in the
  // "short on stock" view, not here, and this stays a *narrowing* of match rather than a separate
  // mutually-exclusive filter so "Ready to pack" itself never loses these orders.
  if (stockStatus === 'ready' && req.query.restockedOnly === 'true') {
    addRestockedCandidateFilter(match);
  }

  // Delivery Partners dashboard's tile filter — same candidate-fetch-then-narrow-_id shape as the
  // stockStatus block above, bucketed off the raw courierStatus text via bucketForCourierStatus
  // (see @zetsales/shared) rather than `stage`, since OrderStage can't distinguish several distinct
  // courier states. NOTE: like the stockStatus block, this clobbers rather than intersects an
  // already-narrowed match._id — harmless today since no caller sends both filters at once.
  if (typeof req.query.courierStatusBucket === 'string' && req.query.courierStatusBucket.trim()) {
    const requested = new Set(
      req.query.courierStatusBucket
        .split(',')
        .map((b) => b.trim())
        .filter((b): b is CourierStatusBucket => (COURIER_STATUS_BUCKETS as readonly string[]).includes(b))
    );
    if (requested.size > 0) {
      const candidates = await db.collection('orders').find(match, { projection: { courierPartner: 1, courierStatus: 1 } }).toArray();
      const matchedIds = candidates
        .filter((o) => requested.has(bucketForCourierStatus(o.courierPartner ?? null, o.courierStatus ?? null)))
        .map((o) => o._id);
      match._id = { $in: matchedIds };
    }
  }

  const sortKey = typeof req.query.sortKey === 'string' && req.query.sortKey in SORT_FIELD_MAP ? req.query.sortKey : 'date';
  const sortDir = req.query.sortDir === 'asc' ? 1 : -1;
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 50));

  const pipeline = [
    { $match: match },
    { $sort: { [SORT_FIELD_MAP[sortKey]]: sortDir } },
    {
      $facet: {
        data: [{ $skip: (page - 1) * pageSize }, { $limit: pageSize }],
        totalCount: [{ $count: 'count' }],
      },
    },
  ];

  const [result] = await db.collection('orders').aggregate(pipeline).toArray();
  await attachLineItemImages(db, tenantId, result?.data ?? []);
  const orders = (result?.data ?? []).map(toOrderDto);
  await attachBlockedFlags(db, tenantId, orders);
  await attachReturningFlags(db, tenantId, orders);
  await attachRiskLabels(db, tenantId, orders);
  await attachDuplicateFlags(db, tenantId, orders);
  const total = result?.totalCount?.[0]?.count ?? 0;

  res.json({ success: true, orders, total, page, pageSize });
}

// Packing-stage-and-beyond orders — a fixed filter, not a general-purpose tab, so this stays a
// dedicated endpoint rather than another TAB_KEYS entry. Confirmed orders are deliberately
// excluded: an invoice is only meaningful once an order has actually reached packing, same
// reasoning as canPrintPackingSlip on the frontend.
// `?source=` mirrors the Print Out page's own packing/readyForPickup/both source selector (see
// PrintOutPage.tsx's PACKING_SOURCE_OPTIONS) so the invoice queue can be scoped the same way the
// packing-slip/combined tasks already are; defaults to 'packing' (Processing only) when omitted.
// Deliberately does NOT filter out already-printed orders — the frontend shows a "Printed" pill
// on those instead, so staff can still find and reprint/reprint-a-copy without them vanishing.
export async function getReadyToPrintOrders(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const source = req.query.source;
  const stage =
    source === 'readyForPickup'
      ? 'Ready for Pickup'
      : source === 'both'
        ? { $in: ['Processing', 'Ready for Pickup'] }
        : 'Processing';
  const match = { tenantId, stage };

  const total = await db.collection('orders').countDocuments(match);
  const docs = await db.collection('orders').find(match).sort({ createdAt: 1 }).limit(300).toArray();
  await attachLineItemImages(db, tenantId, docs);
  const orders = docs.map(toOrderDto);
  await attachBlockedFlags(db, tenantId, orders);
  await attachReturningFlags(db, tenantId, orders);
  await attachRiskLabels(db, tenantId, orders);
  await attachDuplicateFlags(db, tenantId, orders);

  res.json({ success: true, orders, total });
}

const markPrintedSchema = z.object({ orderIds: z.array(z.string().min(1)).min(1) });

// Stamped the moment a print actually fires (see PrintOrderModal.tsx / CourierLabelModal.tsx), not
// when a print dialog merely opens — a cancelled print shouldn't silently drop an order out of the
// ready-to-pack count.
export async function markOrdersPrinted(req: AuthenticatedRequest, res: Response) {
  const parsed = markPrintedSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'orderIds is required.' });
    return;
  }
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const ids = parsed.data.orderIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
  await ensureInvoiceNumbers(tenantId, ids, req.user!.email, 'printed');
  await db.collection('orders').updateMany({ _id: { $in: ids }, tenantId }, { $set: { printedAt: new Date() } });
  const docs = await db.collection('orders').find({ _id: { $in: ids }, tenantId }).toArray();
  await attachLineItemImages(db, tenantId, docs);
  const orders = docs.map(toOrderDto);
  await attachBlockedFlags(db, tenantId, orders);
  await attachReturningFlags(db, tenantId, orders);
  await attachRiskLabels(db, tenantId, orders);
  await attachDuplicateFlags(db, tenantId, orders);
  res.json({ success: true, orders });
}

export async function ensureOrderInvoices(req: AuthenticatedRequest, res: Response) {
  const parsed = markPrintedSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'orderIds is required.' });
    return;
  }
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const ids = parsed.data.orderIds.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
  await ensureInvoiceNumbers(tenantId, ids, req.user!.email, 'printed');
  const docs = await db.collection('orders').find({ _id: { $in: ids }, tenantId }).toArray();
  await attachLineItemImages(db, tenantId, docs);
  const orders = docs.map(toOrderDto);
  await attachBlockedFlags(db, tenantId, orders);
  await attachReturningFlags(db, tenantId, orders);
  await attachRiskLabels(db, tenantId, orders);
  await attachDuplicateFlags(db, tenantId, orders);
  res.json({ success: true, orders });
}

// "Is this KPI trending up or down" — measured as orders *placed* in the last 7 days that match
// `extraMatch` (usually "currently in stage X") vs the 7 days before that. This is a real,
// consistently-computable signal (unlike e.g. "time entered this stage", which most orders never
// got a history event for), even though it's a proxy: a Cancelled-today order counts against
// "cancelled" regardless of when it was placed, which is what a seller actually wants to see.
async function volumeTrend(
  baseMatch: Record<string, unknown>,
  extraMatch: Record<string, unknown>,
  now: Date,
  d7: Date,
  d14: Date,
  sumField?: string
): Promise<number | null> {
  const db = getDb();
  const windowValue = async (from: Date, to: Date) => {
    const [agg] = await db
      .collection('orders')
      .aggregate([
        { $match: { ...baseMatch, ...extraMatch, createdAt: { $gte: from, $lt: to } } },
        { $group: { _id: null, count: { $sum: 1 }, sum: { $sum: sumField ? `$${sumField}` : 0 } } },
      ])
      .toArray();
    return sumField ? agg?.sum ?? 0 : agg?.count ?? 0;
  };
  const current = await windowValue(d7, now);
  const previous = await windowValue(d14, d7);
  if (previous > 0) return Math.round(((current - previous) / previous) * 100);
  return current > 0 ? 100 : null;
}

// RTO rate (rtoOrders / totalOrders, same 'Returned'-only definition as rtoOrders/rtoTrend above)
// compared as a rate between the two windows — a relative change in the rate itself, not a
// percentage-point difference, matching how getAnalyticsSummary trends its own rate metrics.
async function rtoRateTrend(baseMatch: Record<string, unknown>, now: Date, d7: Date, d14: Date): Promise<number | null> {
  const db = getDb();
  const windowRate = async (from: Date, to: Date) => {
    const [agg] = await db
      .collection('orders')
      .aggregate([
        { $match: { ...baseMatch, createdAt: { $gte: from, $lt: to } } },
        { $group: { _id: null, total: { $sum: 1 }, rto: { $sum: { $cond: [{ $eq: ['$stage', 'Returned'] }, 1, 0] } } } },
      ])
      .toArray();
    const total = agg?.total ?? 0;
    return total > 0 ? ((agg?.rto ?? 0) / total) * 100 : 0;
  };
  const current = await windowRate(d7, now);
  const comparison = await windowRate(d14, d7);
  if (comparison > 0) return Math.round(((current - comparison) / comparison) * 100);
  return current > 0 ? 100 : null;
}

// Powers the stats row (KPI cards) and the tab count badges in one round trip, so the numbers on
// the tabs always agree with what listOrders would actually return for them.
export async function getOrderStats(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const baseMatch: Record<string, unknown> = { tenantId };
  if (typeof req.query.storeId === 'string' && req.query.storeId !== 'all') baseMatch.storeId = req.query.storeId;
  const scopedMatch: Record<string, unknown> = { ...baseMatch };
  if (typeof req.query.dateFrom === 'string' || typeof req.query.dateTo === 'string') {
    const range: Record<string, Date> = {};
    if (typeof req.query.dateFrom === 'string') range.$gte = new Date(req.query.dateFrom);
    if (typeof req.query.dateTo === 'string') range.$lte = new Date(req.query.dateTo);
    scopedMatch.createdAt = range;
  }

  const tabCountsAgg = await db
    .collection('orders')
    .aggregate([
      { $match: scopedMatch },
      {
        $facet: Object.fromEntries(
          TAB_KEYS.map((key) => [key, [{ $match: tabMatch(key === 'all' ? undefined : key) }, { $count: 'count' }]])
        ),
      },
    ])
    .toArray();

  const tabCounts = Object.fromEntries(
    TAB_KEYS.map((key) => [key, tabCountsAgg[0]?.[key]?.[0]?.count ?? 0])
  ) as Record<TabKey, number>;

  const [oldestPending] = await db
    .collection('orders')
    .aggregate([{ $match: { ...scopedMatch, ...tabMatch('pending') } }, { $sort: { createdAt: 1 } }, { $limit: 1 }, { $project: { createdAt: 1 } }])
    .toArray();
  const oldestPendingMinutes = oldestPending ? Math.round((Date.now() - new Date(oldestPending.createdAt).getTime()) / 60_000) : null;

  // Backs RestockedOrdersBanner — Confirmed orders that were short at confirm time and have since
  // become fully coverable. Only counts wasShortOfStock candidates (cheap query) then checks each
  // against current stock, same as the "Ready to pack" filter above, so the banner count never
  // disagrees with what "Restocked only" actually lists.
  const restockedCandidates = await db
    .collection('orders')
    .find({ ...baseMatch, stage: 'Confirmed', ...restockedCandidateExpr() }, { projection: { lineItems: 1 } })
    .toArray();
  let restockedReadyCount = 0;
  if (restockedCandidates.length > 0) {
    const candidateSkus = [...new Set(restockedCandidates.flatMap((o) => (o.lineItems ?? []).map((li: { sku: string | null }) => li.sku).filter((s: string | null): s is string => !!s)))];
    const freeBySku = await computeFreeBySku(db, tenantId, candidateSkus);
    restockedReadyCount = restockedCandidates.filter((o) => !orderHasShortfall(o.lineItems ?? [], freeBySku)).length;
  }

  const now = new Date();
  const d7 = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const d14 = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

  const [
    totalOrdersTrend,
    totalRevenueTrend,
    pendingTrend,
    confirmedTrend,
    processingTrend,
    deliveredTrend,
    rtoTrend,
    cancelledTrend,
    confirmedAmountTrend,
    cancelledAmountTrend,
    courierBookedTrend,
    codDueTrend,
    holdTrend,
    codOutstandingTrend,
    rtoRateTrendValue,
    rtoCount,
    cancelledCount,
    codOutstandingAgg,
    confirmedAmountAgg,
    cancelledAmountAgg,
    totalsAgg,
    dailyAgg,
  ] = await Promise.all([
    volumeTrend(baseMatch, {}, now, d7, d14),
    volumeTrend(baseMatch, {}, now, d7, d14, 'total'),
    volumeTrend(baseMatch, tabMatch('pending'), now, d7, d14),
    volumeTrend(baseMatch, tabMatch('confirmed'), now, d7, d14),
    volumeTrend(baseMatch, tabMatch('processing'), now, d7, d14),
    volumeTrend(baseMatch, tabMatch('delivered'), now, d7, d14),
    volumeTrend(baseMatch, { stage: 'Returned' }, now, d7, d14),
    volumeTrend(baseMatch, { stage: 'Cancelled' }, now, d7, d14),
    volumeTrend(baseMatch, tabMatch('confirmed'), now, d7, d14, 'total'),
    volumeTrend(baseMatch, { stage: 'Cancelled' }, now, d7, d14, 'total'),
    volumeTrend(baseMatch, tabMatch('courierBooked'), now, d7, d14),
    volumeTrend(baseMatch, tabMatch('codDue'), now, d7, d14),
    volumeTrend(baseMatch, tabMatch('hold'), now, d7, d14),
    volumeTrend(baseMatch, tabMatch('codDue'), now, d7, d14, 'total'),
    rtoRateTrend(baseMatch, now, d7, d14),
    db.collection('orders').countDocuments({ ...scopedMatch, stage: 'Returned' }),
    db.collection('orders').countDocuments({ ...scopedMatch, stage: 'Cancelled' }),
    db
      .collection('orders')
      .aggregate([
        { $match: { ...scopedMatch, paymentStatus: 'COD Pending', stage: { $nin: ['Cancelled', 'Returned'] } } },
        { $group: { _id: null, total: { $sum: '$total' } } },
      ])
      .toArray(),
    db
      .collection('orders')
      .aggregate([{ $match: { ...scopedMatch, ...tabMatch('confirmed') } }, { $group: { _id: null, total: { $sum: '$total' } } }])
      .toArray(),
    db
      .collection('orders')
      .aggregate([{ $match: { ...scopedMatch, stage: 'Cancelled' } }, { $group: { _id: null, total: { $sum: '$total' } } }])
      .toArray(),
    db.collection('orders').aggregate([{ $match: scopedMatch }, { $group: { _id: null, totalRevenue: { $sum: '$total' } } }]).toArray(),
    db
      .collection('orders')
      .aggregate([
        { $match: { ...baseMatch, createdAt: { $gte: d14 } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, count: { $sum: 1 } } },
      ])
      .toArray(),
  ]);
  const dailySeries: { date: string; count: number }[] = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    const key = d.toISOString().slice(0, 10);
    const found = dailyAgg.find((x) => x._id === key);
    dailySeries.push({ date: key, count: found?.count ?? 0 });
  }

  res.json({
    success: true,
    totalOrders: tabCounts.all,
    totalOrdersTrend,
    totalRevenue: totalsAgg[0]?.totalRevenue ?? 0,
    totalRevenueTrend,
    pendingTrend,
    confirmedTrend,
    oldestPendingMinutes,
    processingTrend,
    deliveredTrend,
    rtoOrders: rtoCount,
    rtoTrend,
    cancelledOrders: cancelledCount,
    cancelledTrend,
    codOutstanding: codOutstandingAgg[0]?.total ?? 0,
    codOutstandingTrend,
    rtoRateTrend: rtoRateTrendValue,
    confirmedAmount: confirmedAmountAgg[0]?.total ?? 0,
    confirmedAmountTrend,
    cancelledAmount: cancelledAmountAgg[0]?.total ?? 0,
    cancelledAmountTrend,
    courierBookedTrend,
    codDueTrend,
    holdTrend,
    tabCounts,
    dailySeries,
    restockedReadyCount,
  });
}

// Powers the Delivery Partners dashboard's status tiles — same "recompute alongside the filtered
// list" shape as getOrderStats/tabCounts above, but bucketed off the raw courierStatus text rather
// than stage (see bucketForCourierStatus in @zetsales/shared): OrderStage collapses several distinct
// courier states into one stage and can't tell them apart for this view. In-Node counting rather
// than a Mongo $facet — fine at expected per-tenant shipment volumes.
export async function getCourierShipmentStats(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const match: Record<string, unknown> = { tenantId, courierPartner: { $ne: null } };
  if (typeof req.query.storeId === 'string' && req.query.storeId !== 'all') match.storeId = req.query.storeId;
  if (typeof req.query.courierPartner === 'string' && req.query.courierPartner.trim()) {
    const escaped = req.query.courierPartner.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    match.courierPartner = new RegExp(escaped, 'i');
  }
  if (typeof req.query.dateFrom === 'string' || typeof req.query.dateTo === 'string') {
    const range: Record<string, Date> = {};
    if (typeof req.query.dateFrom === 'string') range.$gte = new Date(req.query.dateFrom);
    if (typeof req.query.dateTo === 'string') range.$lte = new Date(req.query.dateTo);
    match.createdAt = range;
  }

  const docs = await db.collection('orders').find(match, { projection: { courierPartner: 1, courierStatus: 1 } }).toArray();
  const bucketCounts = Object.fromEntries(COURIER_STATUS_BUCKETS.map((b) => [b, 0])) as Record<CourierStatusBucket, number>;
  for (const doc of docs) bucketCounts[bucketForCourierStatus(doc.courierPartner ?? null, doc.courierStatus ?? null)] += 1;

  res.json({ success: true, total: docs.length, bucketCounts });
}

async function fetchTrendSeries(baseMatch: Record<string, unknown>, window: TrendWindow, granularity: TrendGranularity, bucketCount: number) {
  const db = getDb();
  const agg = await db
    .collection('orders')
    .aggregate([
      { $match: { ...baseMatch, createdAt: { $gte: window.from, $lt: window.to } } },
      {
        $group: {
          _id: bucketIndexExpr(granularity, window.from),
          totalOrders: { $sum: 1 },
          totalRevenue: { $sum: '$total' },
          pending: { $sum: { $cond: [{ $in: ['$stage', ['Pending', 'Flagged']] }, 1, 0] } },
          confirmed: { $sum: { $cond: [{ $eq: ['$stage', 'Confirmed'] }, 1, 0] } },
          processing: { $sum: { $cond: [{ $eq: ['$stage', 'Processing'] }, 1, 0] } },
          delivered: { $sum: { $cond: [{ $in: ['$stage', ['Delivered', 'Partial Delivered']] }, 1, 0] } },
          cancelled: { $sum: { $cond: [{ $in: ['$stage', ['Cancelled', 'Returned']] }, 1, 0] } },
          confirmedAmount: { $sum: { $cond: [{ $eq: ['$stage', 'Confirmed'] }, '$total', 0] } },
          cancelledAmount: { $sum: { $cond: [{ $eq: ['$stage', 'Cancelled'] }, '$total', 0] } },
        },
      },
    ])
    .toArray();

  const byIndex = new Map(agg.map((a) => [a._id, a]));
  const points = [];
  for (let i = 0; i < bucketCount; i++) {
    const found = byIndex.get(i);
    points.push({
      index: i,
      label: bucketLabel(granularity, window.from, i),
      date: bucketDate(granularity, window.from, i).toISOString(),
      totalOrders: found?.totalOrders ?? 0,
      totalRevenue: found?.totalRevenue ?? 0,
      pending: found?.pending ?? 0,
      confirmed: found?.confirmed ?? 0,
      processing: found?.processing ?? 0,
      delivered: found?.delivered ?? 0,
      cancelled: found?.cancelled ?? 0,
      confirmedAmount: found?.confirmedAmount ?? 0,
      cancelledAmount: found?.cancelledAmount ?? 0,
    });
  }
  return { from: window.from.toISOString(), to: window.to.toISOString(), points };
}

// Powers the per-card trend charts: a full time series for the selected period plus the
// "intelligently" matched comparison period, both bucketed identically so they can be drawn as
// two overlaid lines.
export async function getOrderTrends(req: AuthenticatedRequest, res: Response) {
  const tenantId = req.user!.tenantId!;
  const baseMatch: Record<string, unknown> = { tenantId };
  if (typeof req.query.storeId === 'string' && req.query.storeId !== 'all') baseMatch.storeId = req.query.storeId;

  const range = typeof req.query.range === 'string' ? req.query.range : 'last7';
  const customFrom = typeof req.query.from === 'string' ? req.query.from : undefined;
  const customTo = typeof req.query.to === 'string' ? req.query.to : undefined;
  const { granularity, bucketCount, current, comparison } = resolveRange(range, customFrom, customTo);

  const [currentSeries, comparisonSeries] = await Promise.all([
    fetchTrendSeries(baseMatch, current, granularity, bucketCount),
    fetchTrendSeries(baseMatch, comparison, granularity, bucketCount),
  ]);

  res.json({ success: true, granularity, current: currentSeries, comparison: comparisonSeries });
}

// Computed from real order history for this customer's phone number — not a fabricated score.
// Thresholds are a reasonable starting heuristic for COD sellers: a customer with no delivery
// track record yet is unproven rather than risky, and success rate below 40% is a real red flag.
async function computeOrderRisk(
  tenantId: string,
  customerPhone: string | null,
  excludeOrderId: ObjectId,
  crossTenant: boolean
): Promise<Omit<OrderRiskDTO, 'possibleDuplicateOrders'>> {
  if (!customerPhone) {
    return { label: 'New Customer', totalOrders: 0, deliveredCount: 0, cancelledOrReturnedCount: 0, successRate: null, courierBreakdown: [] };
  }

  const db = getDb();
  const priorOrders = await db
    .collection('orders')
    .find({ ...(crossTenant ? {} : { tenantId }), customerPhone, _id: { $ne: excludeOrderId } })
    .project({ stage: 1, courierPartner: 1 })
    .toArray();

  const totalOrders = priorOrders.length;
  if (totalOrders === 0) {
    return { label: 'New Customer', totalOrders: 0, deliveredCount: 0, cancelledOrReturnedCount: 0, successRate: null, courierBreakdown: [] };
  }

  const deliveredCount = priorOrders.filter((o) => o.stage === 'Delivered' || o.stage === 'Partial Delivered').length;
  const cancelledOrReturnedCount = priorOrders.filter((o) => o.stage === 'Cancelled' || o.stage === 'Returned').length;
  const resolvedCount = deliveredCount + cancelledOrReturnedCount;
  const successRate = resolvedCount > 0 ? Math.round((deliveredCount / resolvedCount) * 100) : null;

  let label: RiskLabel = 'Normal';
  if (successRate !== null) {
    if (successRate >= 70) label = 'Trusted';
    else if (successRate < 40) label = 'Risky';
  }

  // Same delivered/failed split, just grouped per courier partner — this tenant's own history
  // only (Steadfast/Pathao are the only couriers ZetSales models today).
  const courierTotals = new Map<CourierPartner, { delivered: number; failed: number }>();
  for (const o of priorOrders) {
    if (o.courierPartner !== 'Steadfast' && o.courierPartner !== 'Pathao') continue;
    const entry = courierTotals.get(o.courierPartner) ?? { delivered: 0, failed: 0 };
    if (o.stage === 'Delivered' || o.stage === 'Partial Delivered') entry.delivered += 1;
    else if (o.stage === 'Cancelled' || o.stage === 'Returned') entry.failed += 1;
    courierTotals.set(o.courierPartner, entry);
  }
  const courierBreakdown = [...courierTotals.entries()].map(([courierPartner, v]) => ({ courierPartner, ...v }));

  return { label, totalOrders, deliveredCount, cancelledOrReturnedCount, successRate, courierBreakdown };
}

// Bangladesh doesn't observe DST, so its UTC+6 offset is safe to hardcode rather than needing a
// real timezone library — mirrors the Asia/Dhaka bucketing getDuplicateOrders already does via
// Mongo's $dateToString, just computed in JS here since this path is a plain .find(), not an
// aggregation.
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
function dhakaDayBounds(date: Date): { from: Date; to: Date } {
  const shifted = new Date(date.getTime() + DHAKA_OFFSET_MS);
  const dayStartUtc = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - DHAKA_OFFSET_MS);
  return { from: dayStartUtc, to: new Date(dayStartUtc.getTime() + 24 * 60 * 60 * 1000) };
}

// 'YYYY-MM-DD' key for the Asia/Dhaka calendar day a date falls on — matches the $dateToString
// format attachDuplicateFlags/getDuplicateOrders use in their aggregations, so JS-side and
// Mongo-side day keys always agree.
function dhakaDayKey(date: Date): string {
  const shifted = new Date(date.getTime() + DHAKA_OFFSET_MS);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`;
}

// The real-time half of duplicate detection — computed fresh on every order view rather than
// waiting for the retrospective getDuplicateOrders analytics grouping to catch it. Only counts
// still-active siblings (not Cancelled/Returned): a duplicate that's already been resolved one way
// or another isn't a decision staff still need to make on this order.
async function findPossibleDuplicates(tenantId: string, customerPhone: string | null, createdAt: Date, excludeOrderId: ObjectId): Promise<string[]> {
  if (!customerPhone) return [];
  const db = getDb();
  const { from, to } = dhakaDayBounds(createdAt);
  const siblings = await db
    .collection('orders')
    .find({ tenantId, customerPhone, _id: { $ne: excludeOrderId }, createdAt: { $gte: from, $lt: to }, stage: { $nin: ['Cancelled', 'Returned'] } })
    .project({ number: 1 })
    .toArray();
  return siblings.map((s) => s.number);
}

// Maps combined Steadfast + Pathao dashboard fraud-check results onto the same OrderRiskDTO shape
// computeOrderRisk produces, reusing the same label thresholds — so the drawer's RiskBadge/
// courierBreakdown UI works identically regardless of which scope is selected. The label/
// successRate math only ever uses couriers that actually returned something (`available`) — a
// failed check never counts as a real zero. Whether a failed courier still gets its own
// "unavailable" entry in courierBreakdown (so the UI can say "check failed" for that specific
// block) is opt-in via `showUnavailable`: Courier scope wants this (a null result there means a
// live check just failed), but Network scope's null just means "no history for that courier yet"
// — a different, more benign state that shouldn't look like an error.
function courierResultsToRiskDto(
  results: {
    courierPartner: CourierPartner;
    result: { totalDelivered: number; totalCancelled: number; checkedAt?: Date } | null;
    stale?: boolean;
  }[],
  options?: { showUnavailable?: boolean }
): Omit<OrderRiskDTO, 'possibleDuplicateOrders'> {
  const available = results.filter(
    (
      r
    ): r is { courierPartner: CourierPartner; result: { totalDelivered: number; totalCancelled: number; checkedAt?: Date }; stale?: boolean } =>
      r.result !== null
  );
  const deliveredCount = available.reduce((sum, r) => sum + r.result.totalDelivered, 0);
  const cancelledOrReturnedCount = available.reduce((sum, r) => sum + r.result.totalCancelled, 0);
  const totalOrders = deliveredCount + cancelledOrReturnedCount;
  if (available.length === 0 || totalOrders === 0) {
    return { label: 'New Customer', totalOrders: 0, deliveredCount: 0, cancelledOrReturnedCount: 0, successRate: null, courierBreakdown: [] };
  }
  const successRate = Math.round((deliveredCount / totalOrders) * 100);
  let label: RiskLabel = 'Normal';
  if (successRate >= 70) label = 'Trusted';
  else if (successRate < 40) label = 'Risky';
  const toRow = (r: (typeof available)[number]) => ({
    courierPartner: r.courierPartner,
    delivered: r.result.totalDelivered,
    failed: r.result.totalCancelled,
    ...(r.stale ? { stale: true } : {}),
    ...(r.result.checkedAt ? { checkedAt: r.result.checkedAt.toISOString() } : {}),
  });
  return {
    label,
    totalOrders,
    deliveredCount,
    cancelledOrReturnedCount,
    successRate,
    courierBreakdown: options?.showUnavailable
      ? results.map((r) => (r.result === null ? { courierPartner: r.courierPartner, unavailable: true as const } : toRow(r as (typeof available)[number])))
      : available.map(toRow),
  };
}

export async function getOrder(req: AuthenticatedRequest, res: Response) {
  if (!ObjectId.isValid(req.params.id)) {
    res.status(400).json({ success: false, message: 'Invalid order id' });
    return;
  }

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const doc = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId });
  if (!doc) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }

  let risk: OrderRiskDTO;
  // Only meaningful for riskScope=courier — true means the check itself failed/is on cooldown,
  // as distinct from a real result that just happens to be zero. Without this, "integration is
  // down" and "genuinely a new customer" render identically, which defeats the point of being
  // able to tell them apart when something's actually wrong.
  let courierUnavailable = false;
  if (req.query.riskScope === 'courier') {
    // Serves each courier's cached background check if one already landed. Live courier dashboard
    // calls only run on an explicit ?forceRecheck=true request; opening the drawer must stay fast
    // so order details and stock status are not hidden behind slow third-party fraud checks.
    let steadfastCheck = doc.steadfastFraudCheck ?? null;
    let pathaoCheck = doc.pathaoFraudCheck ?? null;
    const forceCourierRecheck = req.query.forceRecheck === 'true';
    const needsSteadfast = forceCourierRecheck;
    const needsPathao = forceCourierRecheck;
    if (needsSteadfast || needsPathao) {
      const [steadfastLive, pathaoLive] = await Promise.all([
        needsSteadfast ? getSteadfastFraudCheck(doc.customerPhone) : Promise.resolve(undefined),
        needsPathao ? getPathaoFraudCheck(doc.customerPhone) : Promise.resolve(undefined),
      ]);
      const setFields: Record<string, unknown> = {};
      if (needsSteadfast) {
        steadfastCheck = steadfastLive ? { ...steadfastLive, checkedAt: new Date() } : null;
        if (steadfastCheck) setFields.steadfastFraudCheck = steadfastCheck;
      }
      if (needsPathao) {
        pathaoCheck = pathaoLive ? { ...pathaoLive, checkedAt: new Date() } : null;
        if (pathaoCheck) setFields.pathaoFraudCheck = pathaoCheck;
      }
      if (Object.keys(setFields).length > 0) {
        await db.collection('orders').updateOne({ _id: doc._id }, { $set: setFields });
      }
    }
    // A live check failing doesn't have to mean "show nothing" — courierFraudHistory (see
    // courierFraudHistory.ts) keeps the last known result for this phone number regardless of
    // which order it came from, so a temporary outage still shows real (if aging) data instead of
    // an empty state. Marked `stale` in the response so the drawer can say how old it is.
    let steadfastStale = false;
    let pathaoStale = false;
    if (!steadfastCheck || !pathaoCheck) {
      const history = await getCourierFraudHistory(doc.customerPhone);
      if (!steadfastCheck && history?.steadfast) {
        steadfastCheck = history.steadfast;
        steadfastStale = true;
      }
      if (!pathaoCheck && history?.pathao) {
        pathaoCheck = history.pathao;
        pathaoStale = true;
      }
    }
    // Only "unavailable" if a phone existed but neither courier could return anything — live or
    // historical. One working courier is still a real, useful result, not a failure state.
    if (doc.customerPhone && !steadfastCheck && !pathaoCheck) courierUnavailable = true;
    const possibleDuplicateOrders = await findPossibleDuplicates(tenantId, doc.customerPhone, doc.createdAt, doc._id);
    risk = {
      ...courierResultsToRiskDto(
        [
          { courierPartner: 'Steadfast', result: steadfastCheck, stale: steadfastStale },
          { courierPartner: 'Pathao', result: pathaoCheck, stale: pathaoStale },
        ],
        { showUnavailable: true }
      ),
      possibleDuplicateOrders,
    };
  } else if (req.query.riskScope === 'store') {
    // This tenant's own orders only — unaffected by courierFraudHistory, which is deliberately
    // cross-tenant/cross-courier data and has no place in a strictly "just my store" view.
    const [riskBase, possibleDuplicateOrders] = await Promise.all([
      computeOrderRisk(tenantId, doc.customerPhone, doc._id, false),
      findPossibleDuplicates(tenantId, doc.customerPhone, doc.createdAt, doc._id),
    ]);
    risk = { ...riskBase, possibleDuplicateOrders };
  } else {
    // ZetSales Network (default/missing riskScope): prefer real courier ground truth already
    // saved in courierFraudHistory over pooling ZetSales' own order records — that history is
    // richer than anything ZetSales' own tenants could ever produce alone, since it reflects
    // every seller this phone has ever ordered from via that courier, not just ZetSales tenants.
    // Only falls back to the cross-tenant order-pooling computation when no courier history
    // exists yet for this phone. Never makes a live courier request — that's what the Courier
    // scope is for; this is an instant read of whatever's already known.
    const history = await getCourierFraudHistory(doc.customerPhone);
    if (history?.steadfast || history?.pathao) {
      const possibleDuplicateOrders = await findPossibleDuplicates(tenantId, doc.customerPhone, doc.createdAt, doc._id);
      risk = {
        ...courierResultsToRiskDto([
          { courierPartner: 'Steadfast', result: history.steadfast ?? null },
          { courierPartner: 'Pathao', result: history.pathao ?? null },
        ]),
        possibleDuplicateOrders,
      };
    } else {
      const [riskBase, possibleDuplicateOrders] = await Promise.all([
        computeOrderRisk(tenantId, doc.customerPhone, doc._id, true),
        findPossibleDuplicates(tenantId, doc.customerPhone, doc.createdAt, doc._id),
      ]);
      risk = { ...riskBase, possibleDuplicateOrders };
    }
  }
  await attachLineItemImages(db, tenantId, [doc]);
  const dto = toOrderDto(doc);
  await attachBlockedFlags(db, tenantId, [dto]);
  await attachReturningFlags(db, tenantId, [dto]);
  await attachRiskLabels(db, tenantId, [dto]);
  await attachDuplicateFlags(db, tenantId, [dto]);
  res.json({ success: true, order: dto, risk, courierUnavailable });
}

export async function getOrderInventorySnapshot(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  if (!ObjectId.isValid(req.params.id)) {
    res.status(400).json({ success: false, message: 'Invalid order id' });
    return;
  }

  const order = await db.collection('orders').findOne(
    { _id: new ObjectId(req.params.id), tenantId },
    { projection: { lineItems: 1 } }
  );
  if (!order) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }

  const skus = [...new Set((order.lineItems ?? []).map((item: any) => item.sku).filter((sku: unknown): sku is string => typeof sku === 'string' && sku.trim().length > 0))];
  if (skus.length === 0) {
    res.json({ success: true, levels: [] });
    return;
  }

  const levels = await db
    .collection('inventoryLevels')
    .find({ tenantId, sku: { $in: skus } })
    .sort({ sku: 1, onHand: -1 })
    .toArray();
  res.json({ success: true, levels: levels.map(inventoryLevelDto) });
}

const createOrderSchema = z.object({
  storeId: z.string().min(1),
  customerName: z.string().trim().min(1).max(200),
  customerPhone: z.string().trim().min(1).max(30),
  customerAltPhone: z.string().trim().max(30).nullable().optional(),
  customerEmail: z.string().trim().max(200).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  deliveryZone: z.string().trim().max(100).nullable().optional(),
  courierSpeed: z.enum(['regular', 'express']).default('regular'),
  paymentMethod: z.enum(['Cash on Delivery', 'bKash', 'Nagad', 'Rocket', 'Card', 'Other']),
  shippingFee: z.number().nonnegative().default(0),
  discount: z.number().nonnegative().default(0),
  advanceAmount: z.number().nonnegative().default(0),
  lineItems: z.array(z.object({ productId: z.string().min(1), variantId: z.string().min(1), quantity: z.number().int().min(1).max(50) })).min(1),
});

// A per-tenant, atomic sequence — manual orders have no Shopify/WooCommerce order to borrow a
// number from, so they get their own `MO-####` scheme instead. Kept in a dedicated `counters`
// collection (not derived from a count of existing orders) so two agents creating orders at the
// same moment can never land on the same number.
async function nextManualOrderNumber(tenantId: string): Promise<string> {
  const db = getDb();
  const result = await db
    .collection('counters')
    .findOneAndUpdate({ _id: `${tenantId}:manualOrder` } as any, { $inc: { seq: 1 } }, { upsert: true, returnDocument: 'after' });
  const seq = (result as any)?.seq ?? 1;
  return `MO-${String(seq).padStart(4, '0')}`;
}

async function ensureInvoiceNumbers(
  tenantId: string,
  orderIds: ObjectId[],
  actor: string | null,
  reason: 'printed' | 'readyForPickup'
): Promise<Map<string, string>> {
  const db = getDb();
  const issued = new Map<string, string>();
  if (orderIds.length === 0) return issued;

  const existing = await db
    .collection('orders')
    .find({ _id: { $in: orderIds }, tenantId, invoiceNo: { $type: 'string' } }, { projection: { _id: 1, invoiceNo: 1 } })
    .toArray();
  for (const order of existing) issued.set(order._id.toString(), order.invoiceNo);

  const missing = await db
    .collection('orders')
    .find({ _id: { $in: orderIds }, tenantId, $or: [{ invoiceNo: null }, { invoiceNo: { $exists: false } }] }, { projection: { _id: 1, storeId: 1 } })
    .toArray();
  for (const order of missing) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const invoiceNo = await nextInvoiceNumberForStore(tenantId, order.storeId);
      const now = new Date();
      try {
        const result = await db.collection('orders').updateOne(
          { _id: order._id, tenantId, $or: [{ invoiceNo: null }, { invoiceNo: { $exists: false } }] },
          {
            $set: { invoiceNo, invoiceIssuedAt: now, updatedAt: now },
            $push: {
              history: {
                label: 'Bill issued',
                detail: reason === 'readyForPickup' ? `${invoiceNo} issued when marked ready for pickup` : `${invoiceNo} issued for printing`,
                at: now,
                by: actor,
              },
            },
          } as any
        );
        if (result.modifiedCount > 0) issued.set(order._id.toString(), invoiceNo);
        else {
          const current = await db.collection('orders').findOne({ _id: order._id, tenantId }, { projection: { invoiceNo: 1 } });
          if (current?.invoiceNo) issued.set(order._id.toString(), current.invoiceNo);
        }
        break;
      } catch (error) {
        if (isDuplicateKeyError(error)) continue;
        throw error;
      }
    }
  }
  return issued;
}

// Phone/walk-in orders that never came through a connected store — reuses the exact same
// server-authoritative pricing as upsellOrder (client only ever names which product/variant/qty,
// never the money) and the same blocked-customer auto-cancel convention synced orders already get,
// so a manual order for a blocked number doesn't need special-case handling anywhere downstream.
export async function createOrder(req: AuthenticatedRequest, res: Response) {
  const parsed = createOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'Invalid order details' });
    return;
  }
  const data = parsed.data;

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const store = await db.collection('stores').findOne({ _id: new ObjectId(data.storeId), tenantId });
  if (!store) {
    res.status(404).json({ success: false, message: 'Store not found' });
    return;
  }

  const lineItems: { title: string; variant: string | null; quantity: number; price: number; sku: string | null; image: string | null }[] = [];
  for (const item of data.lineItems) {
    const product = await db.collection('products').findOne({ _id: new ObjectId(item.productId), tenantId });
    const variant = product ? (product.variants ?? []).find((v: any) => v.id === item.variantId) : null;
    if (!product || !variant) {
      res.status(404).json({ success: false, message: 'One of the selected products/variants could not be found' });
      return;
    }
    lineItems.push({
      title: product.title,
      variant: (variant.optionValues ?? []).join(' / ') || null,
      quantity: item.quantity,
      price: variant.price,
      sku: variant.sku ?? null,
      image: variant.image ?? product.images?.[0] ?? null,
    });
  }

  const subtotal = lineItems.reduce((sum, li) => sum + li.price * li.quantity, 0);
  const total = Math.max(0, subtotal + data.shippingFee - data.discount);
  const now = new Date();
  const blocked = await isCustomerBlocked(tenantId, data.customerPhone);
  // Manual orders previously never went through the same auto-flag heuristic synced orders do —
  // this closes that asymmetry, gated the same way (Fraud Checker must be installed).
  const flagReason = blocked ? null : await maybeAutoFlagForFraud(tenantId, data.customerPhone, total);
  const number = await nextManualOrderNumber(tenantId);

  const history: { label: string; detail: string; at: Date; by: string | null }[] = [
    { label: 'Order placed', detail: 'Created manually', at: now, by: req.user!.email },
  ];
  if (blocked) history.push({ label: 'Cancelled', detail: 'Blocked customer', at: now, by: req.user!.email });
  else if (flagReason) history.push({ label: 'Flagged', detail: flagReason, at: now, by: req.user!.email });

  const doc = {
    tenantId,
    storeId: data.storeId,
    platform: store.platform,
    externalId: `manual-${new ObjectId().toString()}`,
    number,
    stage: blocked ? 'Cancelled' : flagReason ? 'Flagged' : 'Pending',
    stageSource: 'manual',
    heldFromStage: null,
    paymentStatus:
      data.paymentMethod === 'Cash on Delivery' ? (data.advanceAmount > 0 ? 'Advance Paid' : 'COD Pending') : 'Paid',
    paymentMethod: data.paymentMethod,
    subtotal,
    shippingFee: data.shippingFee,
    discount: data.discount,
    advanceAmount: data.advanceAmount,
    total,
    currency: 'BDT',
    tags: ['Manual'],
    customerName: data.customerName,
    customerPhone: data.customerPhone,
    customerAltPhone: data.customerAltPhone ?? null,
    customerEmail: data.customerEmail ?? null,
    address: data.address ?? null,
    lineItems,
    holdReason: null,
    cancelReason: blocked ? 'Blocked customer' : null,
    flagReason: blocked ? null : flagReason,
    note: null,
    rescheduledFor: null,
    isPriorityCall: false,
    priorityNote: null,
    courierPartner: null,
    courierTrackingId: null,
    courierConsignmentId: null,
    courierStatus: null,
    courierSyncedAt: null,
    courierCharge: null,
    courierReturnCharge: null,
    courierZoneTier: detectZoneTier(data.address ?? ''),
    courierSpeed: data.courierSpeed,
    deliveryZone: data.deliveryZone ?? null,
    callAttempts: 0,
    history,
    returnLocation: null,
    fulfillmentWarehouseId: null,
    fulfillmentWarehouseName: null,
    cogsTotal: null,
    createdAt: now,
    updatedAt: now,
  };

  const result = await db.collection('orders').insertOne(doc as any);
  const dto = toOrderDto({ ...doc, _id: result.insertedId });
  await attachBlockedFlags(db, tenantId, [dto]);
  await attachReturningFlags(db, tenantId, [dto]);
  await attachRiskLabels(db, tenantId, [dto]);
  await attachDuplicateFlags(db, tenantId, [dto]);
  void dispatchAppWebhook(tenantId, 'orders/create', dto);
  void checkAndStoreSteadfastFraud(tenantId, { _id: result.insertedId }, doc.customerPhone);
  void checkAndStorePathaoFraud(tenantId, { _id: result.insertedId }, doc.customerPhone);
  res.json({ success: true, order: dto });
}

const ORDER_STAGES = [
  'Pending', 'Flagged', 'Confirmed', 'Processing', 'Ready for Pickup', 'Shipped', 'Out for Delivery',
  'RTO Initiated', 'QC Pending', 'Delivered', 'Partial Delivered', 'Returned', 'Cancelled', 'On Hold',
] as const;
const HOLD_REASONS = [
  'Payment needs verification', 'Address needs confirmation', 'Stock check needed',
  'Customer rescheduled call', "Customer didn't respond",
  'Stock shortfall found', 'Customer unreachable for delivery', 'Address unclear to courier', 'Courier delay',
  'Attempting redelivery', 'Courier dispute', 'Customer says they never refused it',
  'Other',
] as const;
const CANCEL_REASONS = [
  'Customer unreachable', 'Customer changed mind', 'Duplicate order', 'Quantity error', 'Out of stock',
  'Fraud suspected', 'Spam', 'Wrong address', 'Price/payment dispute', 'Blocked customer', 'Other',
] as const;
// What actually happened on a confirmation call — a plain attempt counter can't tell "rang out"
// from "customer picked up and confirmed", which is the difference call-outcome analytics need.
const CALL_OUTCOMES = ['Confirmed', 'Rescheduled', 'Customer Cancelled', 'No Answer', 'Wrong Number', 'Switched Off', 'Busy'] as const;
const PRIORITY_ELIGIBLE_STAGES: OrderStage[] = ['Pending', 'Flagged', 'On Hold', 'Confirmed'];

function canMarkPriorityCall(stage: OrderStage): boolean {
  return PRIORITY_ELIGIBLE_STAGES.includes(stage);
}

const updateOrderSchema = z.object({
  stage: z.enum(ORDER_STAGES).optional(),
  resume: z.boolean().optional(),
  holdReason: z.enum(HOLD_REASONS).nullable().optional(),
  cancelReason: z.enum(CANCEL_REASONS).nullable().optional(),
  flagReason: z.string().trim().max(200).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
  rescheduledFor: z.string().nullable().optional(),
  isPriorityCall: z.boolean().optional(),
  priorityNote: z.string().trim().max(500).nullable().optional(),
  courierPartner: z.enum(['Steadfast', 'Pathao']).nullable().optional(),
  courierTrackingId: z.string().trim().max(100).nullable().optional(),
  courierCharge: z.number().nonnegative().nullable().optional(),
  courierZoneTier: z.enum(['inside', 'outside', 'suburb']).nullable().optional(),
  courierSpeed: z.enum(['regular', 'express']).nullable().optional(),
  deliveryZone: z.string().trim().max(100).nullable().optional(),
  shippingFee: z.number().nonnegative().optional(),
  discount: z.number().nonnegative().optional(),
  advanceAmount: z.number().nonnegative().optional(),
  incrementCallAttempt: z.boolean().optional(),
  callOutcome: z.enum(CALL_OUTCOMES).optional(),
  customerName: z.string().trim().min(1).max(200).optional(),
  customerPhone: z.string().trim().min(1).max(30).optional(),
  customerAltPhone: z.string().trim().max(30).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  // Only ever set server-side (applyOutOfStockPolicy) or cleared server-side (buildOrderUpdate on
  // stage advance) — present in the schema so it can flow through the same patch/setFields plumbing
  // every other field uses, not because a client is expected to send it.
  wasShortOfStock: z.boolean().optional(),
});
type UpdateOrderPatch = z.infer<typeof updateOrderSchema>;

// Shared by the single-order PATCH and the bulk endpoint — same manual-stage marking, same
// heldFromStage capture/restore, same history logging, so a bulk action behaves identically to
// doing the same thing one order at a time.
function buildOrderUpdate(current: any, patch: UpdateOrderPatch, actor: string | null = null) {
  const { stage, resume, incrementCallAttempt, callOutcome, ...rest } = patch;
  const now = new Date();
  const setFields: Record<string, unknown> = { ...rest, updatedAt: now };

  // Editing the address without also touching the zone tier in the same request re-runs the
  // auto-detector, so the suggestion keeps tracking a corrected address — but never overwrites a
  // tier staff picked explicitly (courierZoneTier present in this same patch always wins).
  if (patch.address !== undefined && patch.courierZoneTier === undefined) {
    setFields.courierZoneTier = detectZoneTier(patch.address ?? '');
  }

  // Shipping fee and discount are the only two manual inputs that affect the total — recompute it
  // whenever either changes so "Total" (and "COD to collect") never goes stale relative to what's
  // actually being displayed in the cost breakdown. Discount is a flat amount, not a percentage.
  let codChangeEntry: { label: string; detail: string; at: Date; by: string | null } | null = null;
  if (patch.shippingFee !== undefined || patch.discount !== undefined) {
    const subtotal = current.subtotal ?? current.total ?? 0;
    const shippingFee = patch.shippingFee ?? current.shippingFee ?? 0;
    const discount = patch.discount ?? current.discount ?? 0;
    const nextTotal = Math.max(0, subtotal + shippingFee - discount);
    setFields.total = nextTotal;
    // Recorded separately from the generic stage historyEntry below (this can happen with or
    // without a stage change in the same request) — this is what the "COD amount changed" analytics
    // card and the order timeline both read to show who adjusted the collectible amount and by how
    // much, something that previously went completely untracked.
    const previousTotal = current.total ?? 0;
    if (Math.round(nextTotal * 100) !== Math.round(previousTotal * 100)) {
      codChangeEntry = { label: 'COD amount changed', detail: `৳${previousTotal.toFixed(2)} → ৳${nextTotal.toFixed(2)}`, at: now, by: actor };
    }
  }

  // Recording (or clearing) an advance doesn't touch `total` — it's money already in hand against
  // that total, not a change to what the order is worth. It does make the existing 'Advance Paid'
  // status meaningful for a manually-created/COD order for the first time: a fresh advance flips
  // COD Pending -> Advance Paid, and clearing it back to 0 reverts that — but only that one pair;
  // any other status (Paid/Collected/Refunded/Failed) is left alone.
  let advanceChangeEntry: { label: string; detail: string; at: Date; by: string | null } | null = null;
  if (patch.advanceAmount !== undefined) {
    const previousAdvance = current.advanceAmount ?? 0;
    if (Math.round(patch.advanceAmount * 100) !== Math.round(previousAdvance * 100)) {
      advanceChangeEntry = {
        label: 'Advance updated',
        detail: `৳${previousAdvance.toFixed(2)} → ৳${patch.advanceAmount.toFixed(2)}`,
        at: now,
        by: actor,
      };
    }
    if (patch.advanceAmount > 0 && current.paymentStatus === 'COD Pending') {
      setFields.paymentStatus = 'Advance Paid';
    } else if (patch.advanceAmount === 0 && current.paymentStatus === 'Advance Paid') {
      setFields.paymentStatus = 'COD Pending';
    }
  }

  // Contact info is otherwise untracked once an order syncs in — a name/phone/address correction
  // made mid-call is exactly the kind of change a call center wants attributable later (who fixed a
  // typo'd address, and when), so it gets the same "annotate what changed" treatment as the COD
  // amount above rather than silently overwriting the field.
  const CONTACT_FIELD_LABELS: Record<string, string> = { customerName: 'name', customerPhone: 'phone', customerAltPhone: 'alt phone', address: 'address' };
  const changedContactFields = Object.keys(CONTACT_FIELD_LABELS).filter(
    (key) => (patch as Record<string, unknown>)[key] !== undefined && (patch as Record<string, unknown>)[key] !== (current as Record<string, unknown>)[key]
  );
  const contactChangeEntry =
    changedContactFields.length > 0
      ? { label: 'Contact info updated', detail: changedContactFields.map((k) => CONTACT_FIELD_LABELS[k]).join(', '), at: now, by: actor }
      : null;

  let historyEntry: { label: string; detail: string; at: Date; by: string | null } | null = null;
  if (resume) {
    const restored = current.heldFromStage || 'Pending';
    setFields.stage = restored;
    setFields.stageSource = 'manual';
    setFields.heldFromStage = null;
    setFields.holdReason = null;
    setFields.note = null;
    setFields.rescheduledFor = null;
    if (rest.isPriorityCall === undefined) { setFields.isPriorityCall = false; setFields.priorityNote = null; }
    if (current.wasShortOfStock && restored !== 'Confirmed') setFields.wasShortOfStock = false;
    historyEntry = { label: restored, detail: 'Reattempted from hold', at: now, by: actor };
  } else if (stage) {
    setFields.stage = stage;
    setFields.stageSource = 'manual';
    if (stage === 'On Hold') setFields.heldFromStage = current.stage;
    // Moving back to Pending starts the order over: drop the hold/cancel/flag reasons it carried
    // so it doesn't keep showing as held or cancelled-for-a-reason in Pending.
    if (stage === 'Pending' && current.stage !== 'Pending') {
      setFields.heldFromStage = null;
      if (rest.holdReason === undefined) setFields.holdReason = null;
      if (rest.cancelReason === undefined) setFields.cancelReason = null;
      if (rest.flagReason === undefined) setFields.flagReason = null;
    }
    // The "was a pre-order" breadcrumb only matters while the order is still sitting in Confirmed
    // waiting to be packed — once it actually advances (Processing and beyond), it's been dealt
    // with, so the flag clears rather than lingering as a stale "Restocked" tag. Not cleared on a
    // hold (still logically Confirmed-but-paused) or the manual re-flag-to-Confirmed no-op.
    if (current.wasShortOfStock && stage !== 'On Hold' && stage !== 'Confirmed') setFields.wasShortOfStock = false;
    // `note` only ever gets written by the Hold/Cancel reason menus, as an annotation for that
    // specific hold/cancel — it's not a general-purpose order note. If this transition didn't
    // supply a fresh one (e.g. a plain "Confirm order" / "Mark shipped" click), clear whatever was
    // left over from a previous hold so it doesn't keep showing up as if it still applied.
    if (rest.note === undefined) setFields.note = null;
    if (rest.rescheduledFor === undefined) setFields.rescheduledFor = null;
    // Same reasoning for the manual priority flag — once the order's actually moved on, whatever
    // reason it was flagged for has presumably been dealt with (someone called, stage changed).
    if (rest.isPriorityCall === undefined) { setFields.isPriorityCall = false; setFields.priorityNote = null; }
    const reason = rest.holdReason || rest.cancelReason || rest.flagReason;
    const movedBack = stage === 'Pending' && current.stage !== 'Pending' ? `Moved back from ${current.stage}` : null;
    const detail = [movedBack, reason, rest.note].filter(Boolean).join(' — ') || 'Updated manually';
    historyEntry = { label: stage, detail, at: now, by: actor };
  } else if (rest.isPriorityCall !== undefined) {
    // Marking/unmarking priority on its own, with no stage change — the standalone "Mark priority" /
    // "Unmark priority" action from the drawer. Unmarking always clears the note too, even if this
    // patch didn't explicitly send one — otherwise a stale note would resurface the next time
    // someone re-marks the same order.
    if (!rest.isPriorityCall) setFields.priorityNote = null;
    historyEntry = rest.isPriorityCall
      ? { label: 'Marked priority', detail: rest.priorityNote || 'Flagged for a priority call', at: now, by: actor }
      : { label: 'Priority cleared', detail: 'Unmarked manually', at: now, by: actor };
  }

  // A call attempt is its own event alongside whatever stage change came with it (e.g. "Confirmed"
  // after a call that was answered) — collected into the same $push via $each rather than only
  // ever recording the last one, so time-to-first-contact and per-outcome breakdowns both stay
  // reconstructable from history alone.
  const callEntry = incrementCallAttempt ? { label: 'Call attempt', detail: callOutcome ?? 'No outcome recorded', at: now, by: actor } : null;
  const historyEntries = [historyEntry, callEntry, codChangeEntry, advanceChangeEntry, contactChangeEntry].filter(
    (e): e is NonNullable<typeof e> => e !== null
  );

  const update: Record<string, unknown> = { $set: setFields };
  if (historyEntries.length > 0) update.$push = { history: { $each: historyEntries } };
  if (incrementCallAttempt) update.$inc = { callAttempts: 1 };
  return update;
}

// Fresh-reservation gate — only fires the instant an order would move from having no inventory
// commitment into 'reserved' for the first time (Pending/Flagged -> Confirmed is the only manual
// path that does this). If the best-stocked location can't cover every line item and the matching
// product variant has oversell turned off, this reroutes the whole update to Flagged instead of
// letting it confirm clean — reusing the same "system detected something, a human clears it" stage
// this codebase already has for fraud-risk. Any other case (enough stock, oversell allowed, or not
// a fresh reservation at all) returns the patch untouched.
async function applyOutOfStockPolicy(tenantId: string, current: any, patch: UpdateOrderPatch): Promise<UpdateOrderPatch> {
  if (!patch.stage) return patch;
  const fromState = resolveInventoryState(current.stage, current.heldFromStage);
  const toState = resolveInventoryState(patch.stage, undefined);
  if (fromState !== 'none' || toState !== 'reserved') return patch;

  const shortfalls = await checkStockForConfirm(tenantId, current.lineItems ?? []);
  const blocking = shortfalls.find((s) => s.blocksConfirm);
  if (!blocking) {
    // Some line item was short of free stock but oversell is on for that variant, so confirm goes
    // through anyway — this is the moment an order actually becomes a pre-order. Stamped here (not
    // discovered later by a scan) so "back in stock" can later be told apart from "was always fine,
    // just not packed yet" once stock catches up and both look identical (Confirmed + in stock).
    return shortfalls.length > 0 ? { ...patch, wasShortOfStock: true } : patch;
  }

  const label = blocking.productTitle ?? blocking.sku;
  return {
    ...patch,
    stage: 'Flagged',
    flagReason: `Out of stock: ${label} (${blocking.free} of ${blocking.needed} available) — oversell is off for this variant`,
  };
}

// The two manual transitions where staff are actually about to physically handle stock — picking
// it for packing (Confirmed -> Processing) and marking the packed parcel ready for the courier to
// collect (Processing -> Ready for Pickup). Unlike the fresh-reservation policy above, this is a
// hard gate with no oversell exception: an order already sitting in Processing with nothing on the
// shelf shouldn't be something staff discover only once they've opened the pick/pack checklist.
const FULFILLMENT_GATED_TRANSITIONS: [OrderStage, OrderStage][] = [
  ['Confirmed', 'Processing'],
  ['Processing', 'Ready for Pickup'],
];

async function checkFulfillmentGate(tenantId: string, current: any, patch: UpdateOrderPatch): Promise<string | null> {
  if (!patch.stage) return null;
  const isGated = FULFILLMENT_GATED_TRANSITIONS.some(([from, to]) => current.stage === from && patch.stage === to);
  if (!isGated) return null;

  const readiness = await checkFulfillmentReadiness(tenantId, current.lineItems ?? []);
  return readiness.ready ? null : readiness.reason;
}

// "Move back to Pending" — for an order confirmed, sent to packing or cancelled by mistake. Only
// allowed while nothing has gone to a courier yet: once a consignment exists (tracking id), the
// parcel is in the courier's hands and Pending would no longer be true. On Hold counts as the stage
// it was held from. Stock it held is released by the usual inventory state-diff (Pending = none).
const MOVE_TO_PENDING_FROM: OrderStage[] = ['Flagged', 'Confirmed', 'Processing', 'Cancelled'];

function checkMoveToPendingGate(current: any, patch: UpdateOrderPatch): string | null {
  if (patch.stage !== 'Pending' || current.stage === 'Pending') return null;
  const effective: OrderStage = current.stage === 'On Hold' ? (current.heldFromStage ?? 'Pending') : current.stage;
  if (effective !== 'Pending' && !MOVE_TO_PENDING_FROM.includes(effective)) {
    return 'Only confirmed, packing, on-hold or cancelled orders can be moved back to Pending.';
  }
  if (current.courierTrackingId) {
    return 'This order is already booked with a courier, so it can no longer go back to Pending.';
  }
  return null;
}

function checkCourierAssignmentGate(current: object, patch: UpdateOrderPatch): string | null {
  const currentStage = 'stage' in current ? current.stage : undefined;
  const requiresCourier =
    (currentStage === 'Processing' && patch.stage === 'Ready for Pickup') ||
    (currentStage === 'Ready for Pickup' && patch.stage === 'Shipped');
  if (!requiresCourier) return null;
  const currentCourierPartner = 'courierPartner' in current ? current.courierPartner : undefined;
  const courierPartner = patch.courierPartner === undefined ? currentCourierPartner : patch.courierPartner;
  return courierPartner ? null : 'Select a courier before moving this order to courier handover.';
}

// Read-only precheck for the same gate `updateOrder` enforces — lets the Orders UI disable
// "Process order"/"Mark shipped" (and explain why) before staff click, instead of only finding out
// from a rejected request after the fact. Computed fresh from live inventory every time, same as
// the shortfall/velocity numbers elsewhere in this codebase — nothing here is cached or stored.
export async function getOrderFulfillmentStatus(req: AuthenticatedRequest, res: Response) {
  if (!ObjectId.isValid(req.params.id)) {
    res.status(400).json({ success: false, message: 'Invalid order id' });
    return;
  }

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const doc = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId }, { projection: { lineItems: 1 } });
  if (!doc) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }

  const readiness = await checkFulfillmentReadiness(tenantId, doc.lineItems ?? []);
  res.json({ success: true, ready: readiness.ready, reason: readiness.reason });
}

// Stage/hold/cancel/courier/zone/etc are all local-to-ZetSales — none of this pushes back to
// Shopify/WooCommerce, since those platforms have no matching concepts (confirmation calls,
// courier handover, delivery zones). Setting `stage` here marks it manual so the next webhook
// sync won't silently overwrite the human's call (see upsertShopifyOrder/upsertWooOrder).
export async function updateOrder(req: AuthenticatedRequest, res: Response) {
  const parsed = updateOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'Invalid update payload' });
    return;
  }
  // wasShortOfStock is only ever set by applyOutOfStockPolicy / cleared by buildOrderUpdate below —
  // strip anything a client sent for it so a PATCH body can't forge the "was a pre-order" badge.
  delete parsed.data.wasShortOfStock;

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const current = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId });
  if (!current) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }

  const courierBlockReason = checkCourierAssignmentGate(current, parsed.data) ?? checkMoveToPendingGate(current, parsed.data);
  if (courierBlockReason) {
    res.status(409).json({ success: false, message: courierBlockReason });
    return;
  }
  const blockReason = await checkFulfillmentGate(tenantId, current, parsed.data);
  if (blockReason) {
    res.status(409).json({ success: false, message: blockReason });
    return;
  }
  if (parsed.data.isPriorityCall === true && !canMarkPriorityCall(current.stage)) {
    res.status(409).json({ success: false, message: 'Priority calls can only be marked before fulfillment starts.' });
    return;
  }

  const patch = await applyOutOfStockPolicy(tenantId, current, parsed.data);
  const update = buildOrderUpdate(current, patch, req.user!.email);
  const result = await db.collection('orders').findOneAndUpdate({ _id: new ObjectId(req.params.id), tenantId }, update, { returnDocument: 'after' });

  if (!result) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }

  if (result.stage !== current.stage || result.heldFromStage !== current.heldFromStage) {
    const fromState = resolveInventoryState(current.stage, current.heldFromStage);
    const toState = resolveInventoryState(result.stage, result.heldFromStage);
    const { cogsDelta, warehouse } = await applyInventoryStageEffect(tenantId, current.lineItems, fromState, toState);
    if (cogsDelta !== 0) {
      await db.collection('orders').updateOne({ _id: result._id }, { $inc: { cogsTotal: cogsDelta } });
      result.cogsTotal = (result.cogsTotal ?? 0) + cogsDelta;
    }
    await recordFulfillmentWarehouse({ _id: result._id, tenantId }, fromState, warehouse);
    if (fromState === 'none' && warehouse && !result.fulfillmentWarehouseId) {
      result.fulfillmentWarehouseId = warehouse.warehouseId;
      result.fulfillmentWarehouseName = warehouse.warehouseName;
    }
  }
  if (result.stage === 'Ready for Pickup' && current.stage !== 'Ready for Pickup') {
    const issued = await ensureInvoiceNumbers(tenantId, [result._id], req.user!.email, 'readyForPickup');
    const invoiceNo = issued.get(result._id.toString());
    if (invoiceNo) {
      result.invoiceNo = invoiceNo;
      result.invoiceIssuedAt = result.invoiceIssuedAt ?? new Date();
    }
    const dispatched = await dispatchCourierConsignment(tenantId, result);
    if (dispatched) Object.assign(result, dispatched);
  }
  if (result.stage === 'Returned' && current.stage !== 'Returned') {
    const returned = await applyCourierReturnCharge(tenantId, result);
    if (returned) Object.assign(result, returned);
  }

  const dto = toOrderDto(result);
  await attachBlockedFlags(db, tenantId, [dto]);
  await attachReturningFlags(db, tenantId, [dto]);
  await attachRiskLabels(db, tenantId, [dto]);
  await attachDuplicateFlags(db, tenantId, [dto]);
  void dispatchAppWebhook(tenantId, 'orders/updated', dto);
  if (result.stage === 'Confirmed' && current.stage !== 'Confirmed') void dispatchAppWebhook(tenantId, 'orders/confirmed', dto);
  if (result.stage === 'Cancelled' && current.stage !== 'Cancelled') void dispatchAppWebhook(tenantId, 'orders/cancelled', dto);
  if (result.platform === 'zetsite') void syncZetSiteOrderStatuses();
  res.json({ success: true, order: dto });
}

const upsellSchema = z.object({
  productId: z.string().min(1),
  variantId: z.string().min(1),
  quantity: z.number().int().min(1).max(50),
});

// Editable while an order still physically lives in the warehouse — before confirmation
// (Pending/Flagged) or after, while it's still sitting there waiting to be packed and handed to a
// courier (Confirmed/Processing/Ready for Pickup). Once it's actually Shipped or later, the parcel
// is out the door and its contents are physically fixed — editing at that point wouldn't reflect
// what's really in the box.
const LINE_ITEM_EDITABLE_STAGES: OrderStage[] = ['Pending', 'Flagged', 'Confirmed', 'Processing', 'Ready for Pickup'];

// Adding a product to an order that already has stock reserved (Confirmed and later, see
// resolveInventoryState) must reserve stock for the new line item too, the same way confirming
// reserves every line item — otherwise `reserved` would silently undercount what this order is
// actually holding, and the upsold item would look "free" to every other order competing for the
// same stock. Pending/Flagged orders have nothing reserved yet, so nothing to do there.
export async function upsellOrder(req: AuthenticatedRequest, res: Response) {
  const parsed = upsellSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'Invalid product/quantity' });
    return;
  }

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const current = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId });
  if (!current) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }
  if (!LINE_ITEM_EDITABLE_STAGES.includes(current.stage)) {
    res.status(400).json({ success: false, message: 'Products can only be added before the order ships.' });
    return;
  }

  const { productId, variantId, quantity } = parsed.data;
  const product = await db.collection('products').findOne({ _id: new ObjectId(productId), tenantId });
  if (!product) {
    res.status(404).json({ success: false, message: 'Product not found' });
    return;
  }
  const variant = (product.variants ?? []).find((v: any) => v.id === variantId);
  if (!variant) {
    res.status(404).json({ success: false, message: 'Variant not found' });
    return;
  }

  // Priced/named from the variant's own record, not whatever the client sent — the client only
  // ever supplies which product/variant/quantity, never the money.
  const lineItem = {
    title: product.title,
    variant: (variant.optionValues ?? []).join(' / ') || null,
    quantity,
    price: variant.price,
    sku: variant.sku ?? null,
    image: variant.image ?? product.images?.[0] ?? null,
  };
  const subtotal = (current.subtotal ?? current.total ?? 0) + lineItem.price * quantity;
  const total = Math.max(0, subtotal + (current.shippingFee ?? 0) - (current.discount ?? 0));
  const now = new Date();

  const inventoryState = resolveInventoryState(current.stage, current.heldFromStage);
  if (inventoryState === 'reserved') {
    await applyInventoryStageEffect(tenantId, [{ sku: lineItem.sku, variant: lineItem.variant, quantity: lineItem.quantity }], 'none', 'reserved');
  }

  const update: Record<string, unknown> = {
    $push: {
      lineItems: lineItem,
      history: { label: 'Upsell added', detail: `${quantity} × ${product.title}`, at: now, by: req.user!.email, quantity, amount: lineItem.price * quantity },
    },
    $set: { subtotal, total, updatedAt: now },
  };
  const result = await db.collection('orders').findOneAndUpdate({ _id: new ObjectId(req.params.id), tenantId }, update, { returnDocument: 'after' });
  if (!result) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }

  const dto = toOrderDto(result);
  await attachBlockedFlags(db, tenantId, [dto]);
  await attachReturningFlags(db, tenantId, [dto]);
  await attachRiskLabels(db, tenantId, [dto]);
  await attachDuplicateFlags(db, tenantId, [dto]);
  res.json({ success: true, order: dto });
}

// The removal counterpart to upsellOrder — same editable-stages gate, and symmetrically releases
// whatever reservation the removed line item was holding (see upsellOrder for why the reserve side
// exists). Line items have no stable id of their own (see OrderLineItemDTO), so the index the
// drawer is already keying its list by is the only handle available; re-reading the order fresh
// here means that index is always resolved against the current array, not a stale client copy.
// Always leaves at least one item — removing the last one isn't "edit the order," it's "cancel the
// order," which already has its own flow.
export async function removeOrderLineItem(req: AuthenticatedRequest, res: Response) {
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0) {
    res.status(400).json({ success: false, message: 'Invalid line item' });
    return;
  }

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const current = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId });
  if (!current) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }
  if (!LINE_ITEM_EDITABLE_STAGES.includes(current.stage)) {
    res.status(400).json({ success: false, message: 'Products can only be removed before the order ships.' });
    return;
  }
  const lineItems: any[] = current.lineItems ?? [];
  if (index >= lineItems.length) {
    res.status(404).json({ success: false, message: 'Line item not found' });
    return;
  }
  if (lineItems.length <= 1) {
    res.status(400).json({ success: false, message: 'An order needs at least one item — cancel the order instead.' });
    return;
  }

  const [removed] = lineItems.splice(index, 1);
  const subtotal = lineItems.reduce((sum, li) => sum + li.price * li.quantity, 0);
  const total = Math.max(0, subtotal + (current.shippingFee ?? 0) - (current.discount ?? 0));
  const now = new Date();

  const inventoryState = resolveInventoryState(current.stage, current.heldFromStage);
  if (inventoryState === 'reserved') {
    await applyInventoryStageEffect(tenantId, [{ sku: removed.sku, variant: removed.variant, quantity: removed.quantity }], 'reserved', 'none');
  }

  const update: Record<string, unknown> = {
    $set: { lineItems, subtotal, total, updatedAt: now },
    $push: { history: { label: 'Item removed', detail: `${removed.quantity} × ${removed.title}`, at: now, by: req.user!.email } },
  };
  const result = await db.collection('orders').findOneAndUpdate({ _id: new ObjectId(req.params.id), tenantId }, update, { returnDocument: 'after' });
  if (!result) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }

  const dto = toOrderDto(result);
  await attachBlockedFlags(db, tenantId, [dto]);
  await attachReturningFlags(db, tenantId, [dto]);
  await attachRiskLabels(db, tenantId, [dto]);
  await attachDuplicateFlags(db, tenantId, [dto]);
  res.json({ success: true, order: dto });
}

const updateLineItemQuantitySchema = z.object({ quantity: z.number().int().positive() });

// Lets staff fix a mistaken quantity (e.g. "100" typed for "1") in place, rather than cancelling
// the whole order — cancelling would drag down the confirmation-rate KPI for demand that was
// always real, just mis-entered (see 'Quantity error' cancelReason and adjustedConfirmationRate).
// Correcting here also fixes every revenue/AOV report for free, since those read subtotal/total
// live off the order document — no separate "deduction" step needed. Full-recompute style, same
// as removeOrderLineItem, since this mutates an existing item rather than adding one (contrast
// upsellOrder's additive subtotal += formula).
export async function updateLineItemQuantity(req: AuthenticatedRequest, res: Response) {
  const index = Number(req.params.index);
  if (!Number.isInteger(index) || index < 0) {
    res.status(400).json({ success: false, message: 'Invalid line item' });
    return;
  }
  const parsed = updateLineItemQuantitySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'A valid quantity is required' });
    return;
  }

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const current = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId });
  if (!current) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }
  if (!LINE_ITEM_EDITABLE_STAGES.includes(current.stage)) {
    res.status(400).json({ success: false, message: 'Quantities can only be corrected before the order ships.' });
    return;
  }
  const lineItems: any[] = current.lineItems ?? [];
  if (index >= lineItems.length) {
    res.status(404).json({ success: false, message: 'Line item not found' });
    return;
  }

  const item = lineItems[index];
  const previousQuantity = item.quantity;
  const newQuantity = parsed.data.quantity;
  if (newQuantity === previousQuantity) {
    res.json({ success: true, order: toOrderDto(current) });
    return;
  }
  item.quantity = newQuantity;
  const subtotal = lineItems.reduce((sum, li) => sum + li.price * li.quantity, 0);
  const total = Math.max(0, subtotal + (current.shippingFee ?? 0) - (current.discount ?? 0));
  const now = new Date();

  const inventoryState = resolveInventoryState(current.stage, current.heldFromStage);
  if (inventoryState === 'reserved') {
    const delta = newQuantity - previousQuantity;
    if (delta > 0) await applyInventoryStageEffect(tenantId, [{ sku: item.sku, variant: item.variant, quantity: delta }], 'none', 'reserved');
    else if (delta < 0) await applyInventoryStageEffect(tenantId, [{ sku: item.sku, variant: item.variant, quantity: -delta }], 'reserved', 'none');
  }

  // A fresh correction deserves a fresh review if it lands on another unusual quantity — clear any
  // earlier acknowledgment rather than let it silently carry over to a different number.
  const update: Record<string, unknown> = {
    $set: { lineItems, subtotal, total, quantityFlagAcknowledged: false, updatedAt: now },
    $push: { history: { label: 'Quantity corrected', detail: `${previousQuantity} → ${newQuantity} × ${item.title}`, at: now, by: req.user!.email } },
  };
  const result = await db.collection('orders').findOneAndUpdate({ _id: new ObjectId(req.params.id), tenantId }, update, { returnDocument: 'after' });
  if (!result) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }

  const dto = toOrderDto(result);
  await attachBlockedFlags(db, tenantId, [dto]);
  await attachReturningFlags(db, tenantId, [dto]);
  await attachRiskLabels(db, tenantId, [dto]);
  await attachDuplicateFlags(db, tenantId, [dto]);
  res.json({ success: true, order: dto });
}

// Dismisses the unusual-quantity flag without changing the order — staff checked with the
// customer and the large quantity is intentional. Persisted (not just a client-side dismiss) so
// the flag doesn't reappear every time the order is reopened; logged for accountability the same
// way other order edits are.
export async function acknowledgeUnusualQuantity(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const now = new Date();
  const update: Record<string, unknown> = {
    $set: { quantityFlagAcknowledged: true, updatedAt: now },
    $push: { history: { label: 'Quantity confirmed', detail: 'Confirmed as intentional, not a mistake', at: now, by: req.user!.email } },
  };
  const result = await db.collection('orders').findOneAndUpdate({ _id: new ObjectId(req.params.id), tenantId }, update, { returnDocument: 'after' });
  if (!result) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }

  const dto = toOrderDto(result);
  await attachBlockedFlags(db, tenantId, [dto]);
  await attachReturningFlags(db, tenantId, [dto]);
  await attachRiskLabels(db, tenantId, [dto]);
  await attachDuplicateFlags(db, tenantId, [dto]);
  res.json({ success: true, order: dto });
}

// Optional split for a mixed-stock order, usable from three points: a plain Pending/Flagged
// confirm, or a Confirmed order discovered to be mixed at "send to packing" time (see the bulk
// stock-resolution popup — orders/OrdersPage.tsx and PrintOrderModal.tsx). This partitions
// lineItems by real stock, atomically per item (if any part of an item's quantity is short, the
// whole item moves) into two separate orders, both Confirmed: this order keeps just the in-stock
// items, and a new order is created for the out-of-stock items. That new order behaves exactly
// like any other Confirmed order with a stock shortfall — it shows up short in Confirmed Orders
// and in the Pre-Orders shortfall view (both already key off the Confirmed stage), and once it's
// restocked it just gets sent to packing like any other order. No separate stage, no re-confirm
// step.
export async function splitOrder(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const current = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId });
  if (!current) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }
  if (!['Pending', 'Flagged', 'Confirmed'].includes(current.stage)) {
    res.status(400).json({ success: false, message: 'Only an unconfirmed or Confirmed order can be split.' });
    return;
  }

  const lineItems: { title: string; variant: string | null; quantity: number; price: number; sku: string | null; image: string | null }[] =
    current.lineItems ?? [];
  const readyItems: typeof lineItems = [];
  const shortItems: typeof lineItems = [];
  for (const item of lineItems) {
    const resolution = await resolveLineItemStock(db, tenantId, item);
    const free = resolution ? Math.max(0, resolution.free) : Infinity; // untracked SKU has no stock concept — never short
    if (free >= item.quantity) readyItems.push(item);
    else shortItems.push(item);
  }

  if (shortItems.length === 0 || readyItems.length === 0) {
    res.status(400).json({
      success: false,
      message: shortItems.length === 0 ? 'Every item on this order is in stock — nothing to split.' : 'No item on this order is in stock yet.',
    });
    return;
  }

  const now = new Date();
  const actor = req.user!.email;
  const newOrderNumber = await nextManualOrderNumber(tenantId);

  // Splitting a still-unconfirmed order reserves both halves fresh, exactly like a normal
  // Pending/Flagged -> Confirmed transition. Splitting an already-Confirmed order (the "send to
  // packing" case) needs none of that — every line item was already reserved once, in aggregate,
  // when this order first confirmed; re-partitioning which order *document* holds which line item
  // doesn't change any inventoryLevels count, so both halves just carry the existing
  // fulfillmentWarehouse attribution forward instead of triggering a second reservation.
  const wasAlreadyConfirmed = current.stage === 'Confirmed';
  const fromState = resolveInventoryState(current.stage, current.heldFromStage);
  const { cogsDelta, warehouse } = wasAlreadyConfirmed
    ? { cogsDelta: 0, warehouse: null }
    : await applyInventoryStageEffect(tenantId, readyItems, fromState, 'reserved');
  const { cogsDelta: newCogsDelta, warehouse: newWarehouse } = wasAlreadyConfirmed
    ? { cogsDelta: 0, warehouse: null }
    : await applyInventoryStageEffect(tenantId, shortItems, 'none', 'reserved');

  const readySubtotal = readyItems.reduce((sum, li) => sum + li.price * li.quantity, 0);
  const readyTotal = Math.max(0, readySubtotal + (current.shippingFee ?? 0) - (current.discount ?? 0));
  const shortSubtotal = shortItems.reduce((sum, li) => sum + li.price * li.quantity, 0);
  const newOrderDoc = {
    tenantId,
    storeId: current.storeId,
    platform: current.platform,
    externalId: `split-${new ObjectId().toString()}`,
    number: newOrderNumber,
    stage: 'Confirmed' as const,
    stageSource: 'manual',
    heldFromStage: null,
    paymentStatus: current.paymentMethod === 'Cash on Delivery' ? 'COD Pending' : 'Paid',
    paymentMethod: current.paymentMethod,
    subtotal: shortSubtotal,
    shippingFee: 0,
    discount: 0,
    total: shortSubtotal,
    currency: current.currency,
    tags: ['Split'],
    customerName: current.customerName,
    customerPhone: current.customerPhone,
    customerAltPhone: current.customerAltPhone ?? null,
    customerEmail: current.customerEmail ?? null,
    customerNote: current.customerNote ?? null,
    address: current.address ?? null,
    lineItems: shortItems,
    wasShortOfStock: true,
    holdReason: null,
    cancelReason: null,
    flagReason: null,
    splitFromOrderId: current._id.toString(),
    splitFromOrderNumber: current.number,
    splitIntoOrderId: null,
    splitIntoOrderNumber: null,
    note: null,
    rescheduledFor: null,
    isPriorityCall: false,
    priorityNote: null,
    courierPartner: null,
    courierTrackingId: null,
    courierConsignmentId: null,
    courierStatus: null,
    courierSyncedAt: null,
    courierCharge: null,
    courierReturnCharge: null,
    courierZoneTier: current.courierZoneTier ?? null,
    courierSpeed: current.courierSpeed ?? null,
    deliveryZone: current.deliveryZone ?? null,
    callAttempts: 0,
    history: [{ label: 'Confirmed', detail: `Split from #${current.number}`, at: now, by: actor }],
    returnLocation: null,
    // Already-Confirmed splits carry the existing attribution forward (nothing to re-derive); a
    // fresh split's new order gets whatever recordFulfillmentWarehouse resolves below.
    fulfillmentWarehouseId: wasAlreadyConfirmed ? current.fulfillmentWarehouseId ?? null : null,
    fulfillmentWarehouseName: wasAlreadyConfirmed ? current.fulfillmentWarehouseName ?? null : null,
    cogsTotal: newCogsDelta !== 0 ? newCogsDelta : null,
    createdAt: now,
    updatedAt: now,
  };
  const insertResult = await db.collection('orders').insertOne(newOrderDoc as any);
  if (!wasAlreadyConfirmed) {
    await recordFulfillmentWarehouse({ _id: insertResult.insertedId, tenantId }, 'none', newWarehouse);
    if (newWarehouse) {
      newOrderDoc.fulfillmentWarehouseId = newWarehouse.warehouseId;
      newOrderDoc.fulfillmentWarehouseName = newWarehouse.warehouseName;
    }
  }

  const originalUpdate: Record<string, unknown> = {
    $set: {
      lineItems: readyItems,
      subtotal: readySubtotal,
      total: readyTotal,
      stage: 'Confirmed',
      stageSource: 'manual',
      splitIntoOrderId: insertResult.insertedId.toString(),
      splitIntoOrderNumber: newOrderNumber,
      updatedAt: now,
    },
    $push: {
      history: {
        label: 'Confirmed',
        detail: `Split — ${shortItems.length} item${shortItems.length === 1 ? '' : 's'} moved to a separate order #${newOrderNumber}`,
        at: now,
        by: actor,
      },
    },
  };
  const updatedOriginal = await db.collection('orders').findOneAndUpdate({ _id: current._id, tenantId }, originalUpdate, { returnDocument: 'after' });
  if (!updatedOriginal) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }
  if (cogsDelta !== 0) {
    await db.collection('orders').updateOne({ _id: updatedOriginal._id }, { $inc: { cogsTotal: cogsDelta } });
    updatedOriginal.cogsTotal = (updatedOriginal.cogsTotal ?? 0) + cogsDelta;
  }
  await recordFulfillmentWarehouse({ _id: updatedOriginal._id, tenantId }, fromState, warehouse);
  if (fromState === 'none' && warehouse && !updatedOriginal.fulfillmentWarehouseId) {
    updatedOriginal.fulfillmentWarehouseId = warehouse.warehouseId;
    updatedOriginal.fulfillmentWarehouseName = warehouse.warehouseName;
  }

  const newOrderDocWithId = { ...newOrderDoc, _id: insertResult.insertedId };
  const originalDto = toOrderDto(updatedOriginal);
  const createdDto = toOrderDto(newOrderDocWithId);
  await attachBlockedFlags(db, tenantId, [originalDto, createdDto]);
  await attachReturningFlags(db, tenantId, [originalDto, createdDto]);
  await attachRiskLabels(db, tenantId, [originalDto, createdDto]);
  await attachDuplicateFlags(db, tenantId, [originalDto, createdDto]);
  res.json({ success: true, original: originalDto, created: createdDto });
}

// Advisory lock: an agent opening an order to work it claims it so nobody else dials the same
// customer at once. Not a hard mutex — matches on "unclaimed, claimed-but-expired, or already
// claimed by me" so a re-claim (e.g. drawer reopened before the previous claim's cleanup ran) is a
// no-op success rather than a spurious conflict.
export async function claimOrder(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const staleBefore = new Date(Date.now() - CLAIM_STALE_MS);
  const now = new Date();
  const currentOrder = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId });
  if (!currentOrder) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }
  if (!shouldUseCallClaim(currentOrder as any)) {
    res.json({ success: true, order: toOrderDto(currentOrder) });
    return;
  }

  const result = await db.collection('orders').findOneAndUpdate(
    {
      _id: new ObjectId(req.params.id),
      tenantId,
      $or: [{ claimedAt: null }, { claimedAt: { $lt: staleBefore } }, { 'claimedBy.userId': req.user!.id }],
    },
    { $set: { claimedBy: { userId: req.user!.id, email: req.user!.email }, claimedAt: now } },
    { returnDocument: 'after' }
  );

  if (!result) {
    const current = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId }, { projection: { claimedBy: 1, claimedAt: 1, stage: 1, isPriorityCall: 1 } });
    if (!current) {
      res.status(404).json({ success: false, message: 'Order not found' });
      return;
    }
    const claimedBy = resolveActiveClaim(current).claimedBy;
    res.status(409).json({ success: false, message: claimedBy ? `${claimedBy.email} is already calling this customer.` : 'This order is currently locked.', claimedBy });
    return;
  }

  res.json({ success: true, order: toOrderDto(result) });
}

// Keeps a claim alive while the drawer stays open — only extends a claim the caller already holds,
// so a claim that expired and was picked up by someone else can't be silently reclaimed by a late
// heartbeat from the original tab.
export async function heartbeatOrderClaim(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const result = await db.collection('orders').findOneAndUpdate(
    { _id: new ObjectId(req.params.id), tenantId, 'claimedBy.userId': req.user!.id },
    { $set: { claimedAt: new Date() } },
    { returnDocument: 'after' }
  );

  if (!result) {
    res.status(409).json({ success: false, message: 'You no longer hold this claim.' });
    return;
  }
  res.json({ success: true, order: toOrderDto(result) });
}

// Idempotent by design: releasing a claim you no longer hold (already expired, already released,
// picked up by someone else) is a no-op success, not an error — the caller's intent ("I'm done with
// this order") is already satisfied.
export async function releaseOrderClaim(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const result = await db.collection('orders').findOneAndUpdate(
    { _id: new ObjectId(req.params.id), tenantId, 'claimedBy.userId': req.user!.id },
    { $set: { claimedBy: null, claimedAt: null } },
    { returnDocument: 'after' }
  );
  res.json({ success: true, order: result ? toOrderDto(result) : null });
}

const blockCustomerSchema = z.object({
  note: z.string().trim().max(500).nullable().optional(),
});

// Blocks by the phone on *this* order rather than trusting a client-supplied number — the phone
// always comes from the order document itself, so there's no way to block a number you didn't
// actually see on a real order. Once blocked, any future order synced from Shopify/WooCommerce with
// this same phone gets auto-cancelled at sync time (see isCustomerBlocked in upsertShopifyOrder/
// upsertWooOrder) instead of entering the normal Pending/confirmation workflow.
export async function blockCustomer(req: AuthenticatedRequest, res: Response) {
  const parsed = blockCustomerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'Invalid request' });
    return;
  }

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const order = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId }, { projection: { customerPhone: 1 } });
  if (!order) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }
  if (!order.customerPhone) {
    res.status(400).json({ success: false, message: 'This order has no phone number to block.' });
    return;
  }

  await db.collection('blockedCustomers').updateOne(
    { tenantId, phone: order.customerPhone },
    { $set: { tenantId, phone: order.customerPhone, note: parsed.data.note ?? null, blockedAt: new Date(), blockedBy: req.user!.email } },
    { upsert: true }
  );
  void dispatchAppWebhook(tenantId, 'customers/blocked', { phone: order.customerPhone, note: parsed.data.note ?? null });
  res.json({ success: true });
}

export async function unblockCustomer(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const order = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId }, { projection: { customerPhone: 1 } });
  if (!order) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }
  if (order.customerPhone) {
    await db.collection('blockedCustomers').deleteOne({ tenantId, phone: order.customerPhone });
  }
  res.json({ success: true });
}

// COD payment status is otherwise entirely driven by the connected store's own financial_status
// (mapShopifyPaymentStatus/mapWooPaymentStatus never produce 'Collected') — for a COD business the
// actual cash usually clears through a courier settlement, a fact Shopify/WooCommerce has no way to
// know. This is the one manual action that records it, with a real timestamp (unlike everything
// that was inferred before this existed) so COD-collection analytics stop having to guess.
export async function markPaymentCollected(req: AuthenticatedRequest, res: Response) {
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const order = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId });
  if (!order) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }
  if (order.paymentMethod !== 'Cash on Delivery') {
    res.status(400).json({ success: false, message: 'Only Cash on Delivery orders can be marked collected here.' });
    return;
  }
  if (order.paymentStatus === 'Collected') {
    res.status(400).json({ success: false, message: 'Already marked collected.' });
    return;
  }
  // A courier can't have settled cash for a parcel it hasn't delivered yet — without this, an order
  // still sitting in Processing/Shipped could get flagged Collected before any money has actually
  // changed hands anywhere in the chain.
  if (!['Delivered', 'Partial Delivered'].includes(order.stage)) {
    res.status(400).json({ success: false, message: 'Only delivered orders can be marked collected.' });
    return;
  }

  const now = new Date();
  const update: Record<string, unknown> = {
    $set: { paymentStatus: 'Collected', updatedAt: now },
    $push: { history: { label: 'Payment collected', detail: 'Marked collected manually', at: now, by: req.user!.email } },
  };
  const result = await db.collection('orders').findOneAndUpdate({ _id: order._id }, update, { returnDocument: 'after' });
  const dto = toOrderDto(result!);
  await attachBlockedFlags(db, tenantId, [dto]);
  await attachReturningFlags(db, tenantId, [dto]);
  await attachRiskLabels(db, tenantId, [dto]);
  await attachDuplicateFlags(db, tenantId, [dto]);
  void dispatchAppWebhook(tenantId, 'payments/collected', dto);
  res.json({ success: true, order: dto });
}

const bulkRecheckFraudSchema = z.object({ orderIds: z.array(z.string()).min(1).max(500) });

// Fills the admin.orders.index.bulk-action extension target's "Re-check fraud" button — re-runs
// the same auto-flag heuristic createOrder/upsertShopifyOrder/upsertWooOrder apply at creation
// time, for staff who want to sweep a batch of already-existing Pending orders after installing
// or reconfiguring Fraud Checker. Only touches orders still Pending — anything already past that
// has been through a real human review and shouldn't get silently re-flagged.
export async function bulkRecheckFraud(req: AuthenticatedRequest, res: Response) {
  const parsed = bulkRecheckFraudSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'Invalid bulk payload' });
    return;
  }

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const objectIds = parsed.data.orderIds.map((id) => new ObjectId(id));
  const orders = await db.collection('orders').find({ _id: { $in: objectIds }, tenantId, stage: 'Pending' }).toArray();

  let flaggedCount = 0;
  for (const order of orders) {
    const reason = await maybeAutoFlagForFraud(tenantId, order.customerPhone, order.total);
    if (!reason) continue;
    flaggedCount += 1;
    const now = new Date();
    const update: Record<string, unknown> = {
      $set: { stage: 'Flagged', flagReason: reason, updatedAt: now },
      $push: { history: { label: 'Flagged', detail: reason, at: now } },
    };
    await db.collection('orders').updateOne({ _id: order._id }, update);
  }
  res.json({ success: true, checked: orders.length, flaggedCount });
}

const bulkMarkCollectedSchema = z.object({ orderIds: z.array(z.string()).min(1).max(500) });

// The batch counterpart to markPaymentCollected — courier COD settlements arrive as one payout
// covering many delivered parcels at once (see createSettlement above), so reconciling that against
// individual orders one drawer at a time doesn't match how the money actually shows up. Silently
// skips orders that aren't eligible (not COD, already Collected, or not yet delivered — same
// "can't have settled cash for an undelivered parcel" reasoning as the single-order endpoint) rather
// than failing the whole batch, same tolerance bulkUpdateOrders already has for a mixed selection.
export async function bulkMarkPaymentCollected(req: AuthenticatedRequest, res: Response) {
  const parsed = bulkMarkCollectedSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'Invalid bulk payload' });
    return;
  }

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const now = new Date();
  const objectIds = parsed.data.orderIds.map((id) => new ObjectId(id));

  const update: Record<string, unknown> = {
    $set: { paymentStatus: 'Collected', updatedAt: now },
    $push: { history: { label: 'Payment collected', detail: 'Marked collected manually (bulk)', at: now, by: req.user!.email } },
  };
  const eligibleFilter = {
    _id: { $in: objectIds },
    tenantId,
    paymentMethod: 'Cash on Delivery',
    paymentStatus: { $ne: 'Collected' },
    stage: { $in: ['Delivered', 'Partial Delivered'] },
  };
  // updateMany doesn't return the matched docs, and payments/collected needs one dispatch per
  // order — capture the eligible set before mutating it.
  const eligibleOrders = await db.collection('orders').find(eligibleFilter).toArray();
  const result = await db.collection('orders').updateMany(eligibleFilter, update);
  for (const order of eligibleOrders) {
    void dispatchAppWebhook(tenantId, 'payments/collected', toOrderDto({ ...order, paymentStatus: 'Collected', updatedAt: now }));
  }
  res.json({ success: true, matchedCount: result.matchedCount, modifiedCount: result.modifiedCount });
}

const partialDeliverSchema = z.object({
  splits: z.array(z.object({
    sku: z.string().nullable(),
    variant: z.string().nullable(),
    keptQuantity: z.number().int().nonnegative(),
  })).min(1),
});

// "Partial Delivered" isn't one fact — a customer might keep 1 of 4 shirts and hand the rest
// straight back to the same courier on the doorstep. Treating the whole order's quantity as
// delivered (the old one-click behavior) would wrongly deduct all 4 from stock when only 1 was
// actually sold. This takes the real kept/returned split per line item instead: the kept portion
// is consumed like a normal delivery, and the returned portion enters the exact same RTO Initiated
// pipeline as any other return — physically it's the same event (the courier is bringing it
// straight back), it just happens at the doorstep instead of after a failed delivery attempt.
export async function markPartialDelivered(req: AuthenticatedRequest, res: Response) {
  const parsed = partialDeliverSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'A kept quantity for each line item is required.' });
    return;
  }

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const current = await db.collection('orders').findOne({ _id: new ObjectId(req.params.id), tenantId });
  if (!current) {
    res.status(404).json({ success: false, message: 'Order not found' });
    return;
  }

  const now = new Date();
  const keptLineItems: any[] = [];
  const returnedLineItems: any[] = [];
  for (const li of current.lineItems ?? []) {
    const split = parsed.data.splits.find((s) => s.sku === li.sku && s.variant === li.variant);
    const keptQuantity = Math.min(li.quantity, Math.max(0, split?.keptQuantity ?? li.quantity));
    const returnedQuantity = li.quantity - keptQuantity;
    if (keptQuantity > 0) keptLineItems.push({ ...li, quantity: keptQuantity });
    if (returnedQuantity > 0) returnedLineItems.push({ ...li, quantity: returnedQuantity });
  }

  const fromState = resolveInventoryState(current.stage, current.heldFromStage);
  // Returned units simply stay held (a same-state call is a no-op) — same as a full RTO, they
  // aren't available again until QC confirms them back. Kept units move to consumed like a normal
  // delivery. Two separate calls because a single order can't have two different outcomes applied
  // to the same lineItems array in one pass.
  let cogsDelta = 0;
  if (returnedLineItems.length > 0) cogsDelta += (await applyInventoryStageEffect(tenantId, returnedLineItems, fromState, 'reserved')).cogsDelta;
  if (keptLineItems.length > 0) cogsDelta += (await applyInventoryStageEffect(tenantId, keptLineItems, fromState, 'consumed')).cogsDelta;

  const keptTotal = keptLineItems.reduce((sum, li) => sum + li.quantity, 0);
  const returnedTotal = returnedLineItems.reduce((sum, li) => sum + li.quantity, 0);
  const update: Record<string, unknown> = {
    $set: {
      stage: 'Partial Delivered',
      stageSource: 'manual',
      updatedAt: now,
      partialReturn: returnedLineItems.length > 0 ? { lineItems: returnedLineItems, status: 'RTO Initiated', returnLocation: null, updatedAt: now } : null,
    },
    $push: { history: { label: 'Partial Delivered', detail: `${keptTotal} kept, ${returnedTotal} returned`, at: now } },
  };
  if (cogsDelta !== 0) update.$inc = { cogsTotal: cogsDelta };
  const result = await db.collection('orders').findOneAndUpdate({ _id: current._id }, update, { returnDocument: 'after' });

  const dto = toOrderDto(result!);
  await attachBlockedFlags(db, tenantId, [dto]);
  await attachReturningFlags(db, tenantId, [dto]);
  await attachRiskLabels(db, tenantId, [dto]);
  await attachDuplicateFlags(db, tenantId, [dto]);
  res.json({ success: true, order: dto });
}

const bulkUpdateSchema = z.object({
  orderIds: z.array(z.string()).min(1).max(500),
  patch: updateOrderSchema,
});

const dispatchScanSchema = z.object({ code: z.string().trim().min(1).max(120) });

export async function dispatchScanHandover(req: AuthenticatedRequest, res: Response) {
  const parsed = dispatchScanSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'Scan a bill, order, tracking, or consignment code.' });
    return;
  }
  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const raw = parsed.data.code.trim();
  const withoutHash = raw.replace(/^#/, '');
  const candidates = Array.from(new Set([raw, withoutHash, `#${withoutHash}`].filter(Boolean)));
  const order = await db.collection('orders').findOne({
    tenantId,
    $or: [
      { invoiceNo: { $in: candidates } },
      { number: { $in: candidates } },
      { courierConsignmentId: { $in: candidates } },
      { courierTrackingId: { $in: candidates } },
    ],
  });
  if (!order) {
    res.status(404).json({ success: false, message: 'No parcel matches that barcode.' });
    return;
  }
  if (order.stage !== 'Ready for Pickup') {
    res.status(409).json({
      success: false,
      message:
        order.stage === 'Shipped' || order.stage === 'Out for Delivery'
          ? 'This parcel was already handed over.'
          : `This order is ${order.stage}, not Ready for pickup.`,
      order: toOrderDto(order),
    });
    return;
  }

  const now = new Date();
  const update = {
    $set: { stage: 'Shipped', stageSource: 'manual', updatedAt: now },
    $push: { history: { label: 'Shipped', detail: 'Handed over to courier by barcode scan', at: now, by: req.user!.email } },
  } as any;
  const result = await db.collection('orders').findOneAndUpdate({ _id: order._id, tenantId, stage: 'Ready for Pickup' }, update, { returnDocument: 'after' });
  if (!result) {
    res.status(409).json({ success: false, message: 'This parcel changed state before the scan completed.' });
    return;
  }
  const dto = toOrderDto(result);
  await attachBlockedFlags(db, tenantId, [dto]);
  await attachReturningFlags(db, tenantId, [dto]);
  await attachRiskLabels(db, tenantId, [dto]);
  await attachDuplicateFlags(db, tenantId, [dto]);
  res.json({ success: true, order: dto });
}

export async function bulkUpdateOrders(req: AuthenticatedRequest, res: Response) {
  const parsed = bulkUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ success: false, message: 'Invalid bulk update payload' });
    return;
  }
  // See identical note in updateOrder above — wasShortOfStock is server-managed only.
  delete parsed.data.patch.wasShortOfStock;

  const db = getDb();
  const tenantId = req.user!.tenantId!;
  const results: { orderId: string; success: boolean; error?: string }[] = [];

  for (const orderId of parsed.data.orderIds) {
    try {
      const current = await db.collection('orders').findOne({ _id: new ObjectId(orderId), tenantId });
      if (!current) {
        results.push({ orderId, success: false, error: 'Order not found' });
        continue;
      }
      const courierBlockReason = checkCourierAssignmentGate(current, parsed.data.patch) ?? checkMoveToPendingGate(current, parsed.data.patch);
      if (courierBlockReason) {
        results.push({ orderId, success: false, error: courierBlockReason });
        continue;
      }
      const blockReason = await checkFulfillmentGate(tenantId, current, parsed.data.patch);
      if (blockReason) {
        results.push({ orderId, success: false, error: blockReason });
        continue;
      }
      if (parsed.data.patch.isPriorityCall === true && !canMarkPriorityCall(current.stage)) {
        results.push({ orderId, success: false, error: 'Priority calls can only be marked before fulfillment starts.' });
        continue;
      }
      const patch = await applyOutOfStockPolicy(tenantId, current, parsed.data.patch);
      const update = buildOrderUpdate(current, patch, req.user!.email);
      const result = await db.collection('orders').findOneAndUpdate({ _id: new ObjectId(orderId), tenantId }, update, { returnDocument: 'after' });
      if (result && (result.stage !== current.stage || result.heldFromStage !== current.heldFromStage)) {
        const fromState = resolveInventoryState(current.stage, current.heldFromStage);
        const toState = resolveInventoryState(result.stage, result.heldFromStage);
        const { cogsDelta, warehouse } = await applyInventoryStageEffect(tenantId, current.lineItems, fromState, toState);
        if (cogsDelta !== 0) await db.collection('orders').updateOne({ _id: result._id }, { $inc: { cogsTotal: cogsDelta } });
        await recordFulfillmentWarehouse({ _id: result._id, tenantId }, fromState, warehouse);
      }
      if (result && result.stage === 'Ready for Pickup' && current.stage !== 'Ready for Pickup') {
        const issued = await ensureInvoiceNumbers(tenantId, [result._id], req.user!.email, 'readyForPickup');
        const invoiceNo = issued.get(result._id.toString());
        if (invoiceNo) {
          result.invoiceNo = invoiceNo;
          result.invoiceIssuedAt = result.invoiceIssuedAt ?? new Date();
        }
        const dispatched = await dispatchCourierConsignment(tenantId, result);
        if (dispatched) Object.assign(result, dispatched);
      }
      if (result && result.stage === 'Returned' && current.stage !== 'Returned') {
        const returned = await applyCourierReturnCharge(tenantId, result);
        if (returned) Object.assign(result, returned);
      }
      results.push({ orderId, success: true });
    } catch (err) {
      results.push({ orderId, success: false, error: (err as Error).message });
    }
  }

  const successCount = results.filter((r) => r.success).length;
  void syncZetSiteOrderStatuses();
  res.json({ success: successCount > 0, results });
}

// Fires once per order the moment it's marked Ready for Pickup — creates the consignment (and
// tracking code/label) with whichever courier is set on the order, before the parcel has actually
// left the warehouse. Soft-fails on purpose: a missing credential or a courier-side error shouldn't
// block the order from being packed locally, it just means that particular order falls back to manual
// courier tracking (the courierPartner/courierTrackingId fields staff can still edit by hand).
// Returns the fields it wrote (or null if it didn't dispatch) so callers can merge them into the
// response they already built — the DB write here happens after that response's source document
// was read, so without merging, the reply to "mark ready for pickup" would show stale (pre-dispatch)
// data even though a follow-up fetch is correct.
async function dispatchCourierConsignment(tenantId: string, order: any): Promise<Record<string, unknown> | null> {
  if (!order.courierPartner || order.courierConsignmentId) return null;

  try {
    const codAmount = order.paymentMethod === 'Cash on Delivery' ? order.total : 0;
    const zoneTier = order.courierZoneTier ?? 'outside';
    const speed = order.courierSpeed ?? 'regular';
    let consignmentId: string;
    let trackingCode: string | null = null;
    let chargeRate: number | null = null;

    if (order.courierPartner === 'Steadfast') {
      const courier = await getConnectedCourier(tenantId, 'steadfast');
      if (!courier) return null;
      const result = await createSteadfastConsignment(decryptSteadfastCredentials(courier), {
        invoice: order.number,
        recipientName: order.customerName ?? 'Customer',
        recipientPhone: order.customerPhone ?? '',
        recipientAddress: order.address ?? '',
        codAmount,
      });
      consignmentId = result.consignmentId;
      trackingCode = result.trackingCode;
      chargeRate = resolveCourierCharge(courier, zoneTier, speed);
      await markCourierUsed(courier._id);
    } else if (order.courierPartner === 'Pathao') {
      const courier = await getConnectedCourier(tenantId, 'pathao');
      if (!courier) return null;
      const result = await createPathaoOrder(decryptPathaoCredentials(courier), {
        invoice: order.number,
        recipientName: order.customerName ?? 'Customer',
        recipientPhone: order.customerPhone ?? '',
        recipientAddress: order.address ?? '',
        codAmount,
        speed,
      });
      consignmentId = result.consignmentId;
      // Pathao's create-order response has no separate tracking field — merchants and customers
      // both track a Pathao parcel by its consignment id, so that's the value that belongs in
      // courierTrackingId too (otherwise it stays null forever for every Pathao order, unlike Steadfast).
      trackingCode = result.consignmentId;
      chargeRate = resolveCourierCharge(courier, zoneTier, speed);
      await markCourierUsed(courier._id);
    } else {
      return null;
    }

    const updateFields = {
      courierConsignmentId: consignmentId,
      courierTrackingId: trackingCode ?? order.courierTrackingId ?? null,
      courierStatus: 'pending',
      courierSyncedAt: new Date(),
      // Snapshotted now, not looked up later — a rate change afterward shouldn't rewrite what
      // this specific order was actually charged.
      courierCharge: chargeRate,
    };
    const db = getDb();
    await db.collection('orders').updateOne({ _id: order._id, tenantId }, { $set: updateFields });
    return updateFields;
  } catch (err) {
    logger.warn(`[courier] auto-consignment creation failed for order ${order._id?.toString()} via ${order.courierPartner} — order still ships locally: ${(err as Error).message}`);
    return null;
  }
}

// Fires once per order the moment it's marked Returned — snapshots what the courier charges back
// for a failed delivery, the same "snapshot now, don't rewrite it later" reasoning as courierCharge
// above. Only applies to orders that actually made it to a courier (a consignment exists); an order
// cancelled before ever shipping never cost the courier anything to begin with. Returns the field it
// wrote (or null if it didn't) so callers can merge it into an already-built response — see the
// matching comment on dispatchCourierConsignment.
async function applyCourierReturnCharge(tenantId: string, order: any): Promise<Record<string, unknown> | null> {
  if (!order.courierPartner || !order.courierConsignmentId || order.courierReturnCharge != null) return null;

  const provider = order.courierPartner === 'Steadfast' ? 'steadfast' : order.courierPartner === 'Pathao' ? 'pathao' : null;
  if (!provider) return null;
  const courier = await getConnectedCourier(tenantId, provider);
  if (!courier) return null;

  const returnCharge = resolveCourierReturnCharge(courier, order.courierZoneTier ?? 'outside');
  const updateFields = { courierReturnCharge: returnCharge };
  const db = getDb();
  await db.collection('orders').updateOne({ _id: order._id, tenantId }, { $set: updateFields });
  return updateFields;
}

// A courier is only ever allowed to move an order while it's within the courier's own leg of the
// journey — a stale or out-of-order webhook can't reach into stages it has no business touching
// (Cancelled, On Hold, QC Pending, Returned, etc.), the same way upsertShopifyOrder/upsertWooOrder
// refuse to clobber a manually-set stage.
const COURIER_ELIGIBLE_STAGES: OrderStage[] = ['Ready for Pickup', 'Shipped', 'Out for Delivery', 'RTO Initiated'];

// Called by the Steadfast/Pathao webhook handlers once a raw status has been mapped to an
// OrderStage — looks the order up by the consignment id the courier returned when it was created,
// and if the resolved stage is new and in-bounds, applies it exactly like a manual update would
// (history entry, inventory effect), tagged stageSource: 'courier' so the timeline is honest about
// who made the change.
export async function applyCourierStatusUpdate(tenantId: string, courierConsignmentId: string, rawStatus: string, mappedStage: OrderStage | null) {
  const db = getDb();
  const current = await db.collection('orders').findOne({ courierConsignmentId, tenantId });
  if (!current) {
    logger.warn(`[courier] webhook for unknown consignment ${courierConsignmentId} — ignored`);
    return;
  }

  const now = new Date();
  const setFields: Record<string, unknown> = { courierStatus: rawStatus, courierSyncedAt: now, updatedAt: now };
  let historyEntry: { label: string; detail: string; at: Date } | null = null;

  const canRestage = mappedStage != null && mappedStage !== current.stage && COURIER_ELIGIBLE_STAGES.includes(current.stage);
  if (canRestage) {
    setFields.stage = mappedStage;
    setFields.stageSource = 'courier';
    historyEntry = { label: mappedStage as string, detail: `Synced from courier (${rawStatus})`, at: now };
  }

  const update: Record<string, unknown> = { $set: setFields };
  if (historyEntry) update.$push = { history: historyEntry };

  const result = await db.collection('orders').findOneAndUpdate({ _id: current._id }, update, { returnDocument: 'after' });
  if (!result) return;

  if (result.stage !== current.stage) {
    const fromState = resolveInventoryState(current.stage, current.heldFromStage);
    const toState = resolveInventoryState(result.stage, result.heldFromStage);
    const { cogsDelta, warehouse } = await applyInventoryStageEffect(current.tenantId, current.lineItems, fromState, toState);
    if (cogsDelta !== 0) await db.collection('orders').updateOne({ _id: result._id }, { $inc: { cogsTotal: cogsDelta } });
    await recordFulfillmentWarehouse({ _id: result._id, tenantId: current.tenantId }, fromState, warehouse);
  }
}
