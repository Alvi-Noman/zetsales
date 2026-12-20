export interface UserDTO {
    id: string;
    email: string;
    isVerified: boolean;
    tenantId: string | null;
    isOnboarded: boolean;
    businessName: string | null;
    businessSlug: string | null;
    businessUrl: string | null;
    businessType: BusinessType | null;
    role: TeamRole | null;
    installedPlugins: ModuleKey[];
}
export type TeamRole = 'owner' | 'admin' | 'manager' | 'agent' | 'viewer';
export declare const MODULE_KEYS: readonly ["home", "orders", "dispatch", "products", "inventory", "returns", "preOrders", "printOut", "customers", "adPerformance", "customerService", "callCenter", "fraudChecker", "zetSalesAds", "supplyChain", "accounting", "analytics", "integrations", "team", "settings", "hrm"];
export type ModuleKey = (typeof MODULE_KEYS)[number];
export declare const PLUGIN_MODULES: ModuleKey[];
export declare const APP_EXTENSION_TARGETS: readonly ["admin.order-details.block", "admin.order-details.action", "admin.orders.index.row-badge", "admin.orders.index.bulk-action", "admin.products.index.row-badge", "admin.product-details.block", "admin.customers.index.row-badge", "admin.customer-details.block", "admin.home.block", "admin.analytics.block", "admin.topbar.block"];
export type AppExtensionTarget = (typeof APP_EXTENSION_TARGETS)[number];
export type AppAuthType = 'embedded' | 'oauth';
export interface AppManifestDTO {
    key: ModuleKey;
    name: string;
    description: string;
    icon: string;
    authType: AppAuthType;
    extensions: AppExtensionTarget[];
    isEmbeddedApp: boolean;
    homepageUrl?: string;
    sidebarLabel?: string;
    sidebarPath?: string;
    settingsPath?: string;
    clientId?: string;
}
export interface InstalledAppDTO {
    appKey: ModuleKey;
    status: 'installed' | 'revoked';
    installedAt: string;
}
export declare const APP_WEBHOOK_TOPICS: readonly ["orders/create", "orders/updated", "orders/confirmed", "orders/cancelled", "customers/blocked", "products/create", "products/update", "payments/collected", "inventory/low_stock"];
export type AppWebhookTopic = (typeof APP_WEBHOOK_TOPICS)[number];
export interface RoleDefinition {
    role: TeamRole;
    label: string;
    description: string;
    modules: ModuleKey[];
    canManageTeam: boolean;
    canWrite: boolean;
    writableModules?: ModuleKey[];
}
export declare const ROLE_DEFINITIONS: Record<TeamRole, RoleDefinition>;
export declare function canWriteModule(role: TeamRole | null | undefined, module: ModuleKey): boolean;
export type TeamMemberStatus = 'active' | 'invited' | 'suspended';
export interface TeamMemberDTO {
    id: string;
    email: string;
    role: TeamRole;
    status: TeamMemberStatus;
    isYou: boolean;
    invitedAt: string;
    joinedAt: string | null;
}
export type TeamInviteStatus = 'pending' | 'revoked' | 'accepted';
export interface TeamInviteDTO {
    id: string;
    email: string;
    role: TeamRole;
    status: TeamInviteStatus;
    invitedByEmail: string;
    createdAt: string;
    expiresAt: string;
    expired: boolean;
    inviteLink: string;
}
export interface AcceptInvitePreviewDTO {
    email: string;
    role: TeamRole;
    businessName: string;
    valid: boolean;
    reason?: string;
}
export type BusinessType = 'I manufacture my own products' | 'I import my products' | 'I buy from local wholesalers' | 'I dropship — I never hold stock';
export type SalesChannel = 'Facebook' | 'Instagram' | 'WhatsApp' | 'Website' | 'Physical Store';
export interface PreOrderTargetDTO {
    productId: string;
    variantId: string;
    targetQuantity: number;
    updatedAt: string;
}
export type PrintPaperSize = 'A4' | 'A5';
export interface InvoiceTemplateDTO {
    id: string;
    name: string;
    logoUrl: string | null;
    businessNameOverride: string | null;
    address: string | null;
    phone: string | null;
    paperSize: PrintPaperSize;
    showItemImages: boolean;
    showSkuVariant: boolean;
    showCustomerAddress: boolean;
    showPaymentBox: boolean;
    showDeliveryBox: boolean;
    showBarcode: boolean;
    showCodCallout: boolean;
    footerNote: string;
    isDefault: boolean;
    createdAt: string;
    updatedAt: string;
}
export declare const INVOICE_FONT_OPTIONS: readonly ["Helvetica", "Times New Roman", "Georgia", "Arial", "Courier New"];
export type InvoiceFont = (typeof INVOICE_FONT_OPTIONS)[number];
export interface BrandingSettingsDTO {
    logoUrl: string | null;
    invoiceFont: InvoiceFont | null;
}
export interface OnboardingPayload {
    businessName: string;
    businessType: BusinessType;
    phone: string;
    channels: SalesChannel[];
    monthlyOrders: string;
    teamSize: string;
}
export interface BusinessDTO {
    id: string;
    name: string;
    businessType: BusinessType;
    phone: string;
    channels: SalesChannel[];
    monthlyOrders: string;
    teamSize: string;
    currency: string;
    installedPlugins: ModuleKey[];
}
export interface BusinessProfileDTO {
    id: string;
    name: string;
    businessType: BusinessType | null;
    phone: string | null;
    channels: SalesChannel[];
    monthlyOrders: string | null;
    teamSize: string | null;
    currency: string;
    businessSlug: string | null;
    businessUrl: string | null;
}
export interface SessionDTO {
    tokenId: string;
    userAgent: string | null;
    ip: string | null;
    createdAt: string;
    current: boolean;
}
export interface NotificationDTO {
    id: string;
    type: 'new_device_login';
    title: string;
    body: string;
    read: boolean;
    createdAt: string;
    meta: {
        userAgent: string | null;
        ip: string | null;
    };
}
export type UpdateBusinessProfileInput = Partial<Pick<BusinessProfileDTO, 'name' | 'businessType' | 'phone' | 'channels' | 'monthlyOrders' | 'teamSize'>>;
export type StorePlatform = 'shopify' | 'woocommerce' | 'zetsite' | 'csv';
export type StoreStatus = 'connected' | 'error' | 'pending';
export type StoreConnectionMethod = 'oauth' | 'token' | 'keys' | 'manual';
export interface StoreDTO {
    id: string;
    platform: StorePlatform;
    displayName: string;
    shopDomain: string;
    // The live store's address.
    storeUrl: string | null;
    status: StoreStatus;
    connectionMethod: StoreConnectionMethod;
    lastSyncedAt: string | null;
    productCount: number;
    orderCount: number;
    createdAt: string;
}
export type CourierProvider = 'steadfast' | 'pathao';
export type CourierStatus = 'connected' | 'error';
export type CourierZoneTier = 'inside' | 'outside' | 'suburb';
export type CourierSpeed = 'regular' | 'express';
export interface CourierAccountDTO {
    id: string;
    provider: CourierProvider;
    displayName: string;
    status: CourierStatus;
    webhookUrl: string;
    webhookSecret: string;
    deliveryRates: Record<CourierSpeed, Record<CourierZoneTier, number | null>>;
    returnRates: Record<CourierZoneTier, number | null>;
    lastUsedAt: string | null;
    createdAt: string;
}
export interface CourierSummaryDTO {
    id: string;
    provider: CourierProvider;
    displayName: string;
    status: CourierStatus;
    lastUsedAt: string | null;
    createdAt: string;
}
export interface CourierSettlementDTO {
    id: string;
    courierId: string;
    provider: CourierProvider;
    amount: number;
    settledAt: string;
    reference: string | null;
    note: string | null;
    createdBy: string | null;
    createdAt: string;
}
export type CourierHandoverStatus = 'Pending' | 'Confirmed';
export interface EligibleHandoverOrderDTO {
    orderId: string;
    orderNumber: string;
    invoiceNo: string | null;
    customerName: string | null;
    consignmentId: string | null;
    itemCount: number;
    total: number;
    createdAt: string;
}
export interface CourierHandoverOrderRowDTO {
    orderId: string;
    orderNumber: string;
    invoiceNo: string | null;
    customerName: string | null;
    consignmentId: string | null;
    itemCount: number;
    total: number;
}
export interface CourierHandoverItemRowDTO {
    title: string;
    sku: string | null;
    image: string | null;
    quantity: number;
}
export interface CourierHandoverDTO {
    id: string;
    manifestNo: string;
    courierId: string;
    provider: CourierProvider;
    handoverDate: string;
    parcelCount: number;
    itemCount: number;
    totalCodAmount: number;
    status: CourierHandoverStatus;
    confirmedAt: string | null;
    note: string | null;
    createdBy: string | null;
    createdAt: string;
}
export interface CourierHandoverDetailDTO extends CourierHandoverDTO {
    orders: CourierHandoverOrderRowDTO[];
    items: CourierHandoverItemRowDTO[];
}
export interface ProductOptionDTO {
    name: string;
    values: string[];
}
export interface ProductVariantDTO {
    id: string;
    sku: string | null;
    title: string;
    price: number;
    compareAtPrice: number | null;
    inventory: number | null;
    optionValues: string[];
    continueSellingWhenOutOfStock: boolean;
    image?: string | null;
}
export interface ProductDTO {
    id: string;
    storeId: string;
    externalId: string;
    title: string;
    description: string | null;
    category: string | null;
    images: string[];
    weight: number | null;
    weightUnit: ProductWeightUnit;
    sourceUrl: string | null;
    sourcePlatform: ProductSourcePlatform | null;
    options: ProductOptionDTO[];
    variants: ProductVariantDTO[];
    updatedAt: string;
    groupId: string | null;
    // The product's page on its live store.
    url: string | null;
}
export type ProductWeightUnit = 'kg' | 'g' | 'lb' | 'oz';
export type ProductSourcePlatform = 'alibaba' | 'manual' | 'shopify' | 'woocommerce';
export interface ProductVariantInputDTO {
    sku?: string;
    price: number;
    compareAtPrice?: number;
    optionValues: string[];
    continueSellingWhenOutOfStock?: boolean;
    image?: string | null;
    initialQuantity?: number;
}
export interface ProductWritePayload {
    title: string;
    description?: string;
    category?: string;
    images: string[];
    weight?: number;
    weightUnit?: ProductWeightUnit;
    sourceUrl?: string;
    sourcePlatform?: ProductSourcePlatform;
    options: ProductOptionDTO[];
    variants: ProductVariantInputDTO[];
    warehouseId?: string;
    bin?: string;
}
export interface ProductPublishTargetDTO {
    storeId: string;
    collectionIds?: string[];
}
export interface ProductCollectionDTO {
    id: string;
    storeId: string;
    platform: StorePlatform;
    name: string;
    handle?: string | null;
}
export interface SupplierProductDraftDTO extends ProductWritePayload {
    sourcePlatform: 'alibaba';
    sourceUrl: string;
    supplierName?: string | null;
    rawPriceText?: string | null;
    confidence: 'high' | 'medium' | 'low';
    warnings: string[];
}
export interface ProductListItemDTO {
    id: string;
    title: string;
    image: string | null;
    variantCount: number;
    priceMin: number;
    priceMax: number;
    totalStock: number;
    trackedInventoryCount: number;
    updatedAt: string;
    groupId: string | null;
    storeIds: string[];
    url: string | null;
}
export interface ProductPushResultDTO {
    storeId: string;
    displayName: string;
    platform: StorePlatform;
    success: boolean;
    error?: string;
    productId?: string;
}
export type OrderStage = 'Pending' | 'Flagged' | 'Confirmed' | 'Processing' | 'Ready for Pickup' | 'Shipped' | 'Out for Delivery' | 'RTO Initiated' | 'QC Pending' | 'Delivered' | 'Partial Delivered' | 'Returned' | 'Cancelled' | 'On Hold';
export type OrderPaymentStatus = 'COD Pending' | 'Advance Paid' | 'Paid' | 'Collected' | 'Refunded' | 'Failed';
export type CallOutcome = 'Confirmed' | 'Rescheduled' | 'Customer Cancelled' | 'No Answer' | 'Wrong Number' | 'Switched Off' | 'Busy';
export type HoldReason = 'Payment needs verification' | 'Address needs confirmation' | 'Stock check needed' | 'Customer rescheduled call' | "Customer didn't respond" | 'Stock shortfall found' | 'Customer unreachable for delivery' | 'Address unclear to courier' | 'Courier delay' | 'Attempting redelivery' | 'Courier dispute' | 'Customer says they never refused it' | 'Other';
export type CancelReason = 'Customer unreachable' | 'Customer changed mind' | 'Duplicate order' | 'Quantity error' | 'Out of stock' | 'Fraud suspected' | 'Spam' | 'Wrong address' | 'Price/payment dispute' | 'Blocked customer' | 'Other';
export type RiskLabel = 'Trusted' | 'Normal' | 'Risky' | 'New Customer';
export type PaymentMethod = 'Cash on Delivery' | 'bKash' | 'Nagad' | 'Rocket' | 'Card' | 'Other';
export type CourierPartner = 'Steadfast' | 'Pathao';
export declare const COURIER_STATUS_BUCKETS: readonly ["awaiting_sync", "accepted", "picked", "in_transit", "delivered", "partial", "returned", "cancelled", "hold", "other"];
export type CourierStatusBucket = (typeof COURIER_STATUS_BUCKETS)[number];
export declare const COURIER_STATUS_BUCKET_LABEL: Record<CourierStatusBucket, string>;
export declare function bucketForCourierStatus(courierPartner: CourierPartner | null, courierStatus: string | null): CourierStatusBucket;
export interface CourierShipmentStatsDTO {
    total: number;
    bucketCounts: Record<CourierStatusBucket, number>;
}
export interface OrderRiskDTO {
    label: RiskLabel;
    totalOrders: number;
    deliveredCount: number;
    cancelledOrReturnedCount: number;
    successRate: number | null;
    possibleDuplicateOrders: string[];
    courierBreakdown: ({
        courierPartner: CourierPartner;
        delivered: number;
        failed: number;
        stale?: boolean;
        checkedAt?: string;
        unavailable?: false;
    } | {
        courierPartner: CourierPartner;
        unavailable: true;
    })[];
}
export interface OrderLineItemDTO {
    title: string;
    variant: string | null;
    quantity: number;
    price: number;
    sku: string | null;
    image: string | null;
    variantId?: string | null;
    isUnusualQuantity?: boolean;
}
export interface OrderTimelineEventDTO {
    label: string;
    detail: string;
    at: string;
    by?: string | null;
    quantity?: number;
    amount?: number;
}
export type OrderClaimDTO = {
    userId: string;
    email: string;
} | null;
export interface OrderDTO {
    id: string;
    storeId: string;
    platform: StorePlatform;
    externalId: string;
    number: string;
    invoiceNo: string | null;
    invoiceIssuedAt: string | null;
    stage: OrderStage;
    heldFromStage: OrderStage | null;
    paymentStatus: OrderPaymentStatus;
    paymentMethod: PaymentMethod;
    subtotal: number;
    shippingFee: number;
    discount: number;
    advanceAmount: number;
    total: number;
    currency: string;
    tags: string[];
    customerName: string | null;
    customerPhone: string | null;
    customerAltPhone: string | null;
    customerEmail: string | null;
    address: string | null;
    lineItems: OrderLineItemDTO[];
    holdReason: HoldReason | null;
    cancelReason: CancelReason | null;
    flagReason: string | null;
    wasShortOfStock: boolean;
    splitFromOrderId: string | null;
    splitFromOrderNumber: string | null;
    splitIntoOrderId: string | null;
    splitIntoOrderNumber: string | null;
    note: string | null;
    customerNote: string | null;
    rescheduledFor: string | null;
    isPriorityCall: boolean;
    priorityNote: string | null;
    isCustomerBlocked: boolean;
    isReturningCustomer: boolean;
    hasPossibleDuplicate: boolean;
    hasUnusualQuantity: boolean;
    quantityFlagAcknowledged: boolean;
    riskLabel: RiskLabel | null;
    riskSuccessRate: number | null;
    steadfastFraudCheck: {
        totalDelivered: number;
        totalCancelled: number;
        checkedAt: string;
    } | null;
    pathaoFraudCheck: {
        totalDelivered: number;
        totalCancelled: number;
        checkedAt: string;
    } | null;
    courierPartner: CourierPartner | null;
    courierTrackingId: string | null;
    courierConsignmentId: string | null;
    courierStatus: string | null;
    courierSyncedAt: string | null;
    courierCharge: number | null;
    courierReturnCharge: number | null;
    courierZoneTier: CourierZoneTier | null;
    courierSpeed: CourierSpeed | null;
    deliveryZone: string | null;
    callAttempts: number;
    history: OrderTimelineEventDTO[];
    returnLocation: {
        warehouseId: string;
        warehouseName: string;
        bin: string;
    } | null;
    fulfillmentWarehouseId: string | null;
    fulfillmentWarehouseName: string | null;
    cogsTotal: number | null;
    createdAt: string;
    updatedAt: string;
    claimedBy: OrderClaimDTO;
    claimedAt: string | null;
    printedAt: string | null;
}
export type OrderTabKey = 'all' | 'priority' | 'pending' | 'confirmed' | 'processing' | 'courierBooked' | 'shipped' | 'returning' | 'delivered' | 'codDue' | 'hold' | 'cancelled';
export interface OrderDailyStatDTO {
    date: string;
    count: number;
}
export interface OrderStatsDTO {
    totalOrders: number;
    totalOrdersTrend: number | null;
    totalRevenue: number;
    totalRevenueTrend: number | null;
    pendingTrend: number | null;
    confirmedTrend: number | null;
    oldestPendingMinutes: number | null;
    processingTrend: number | null;
    deliveredTrend: number | null;
    rtoOrders: number;
    rtoTrend: number | null;
    cancelledOrders: number;
    cancelledTrend: number | null;
    codOutstanding: number;
    codOutstandingTrend: number | null;
    rtoRateTrend: number | null;
    confirmedAmount: number;
    confirmedAmountTrend: number | null;
    cancelledAmount: number;
    cancelledAmountTrend: number | null;
    courierBookedTrend: number | null;
    codDueTrend: number | null;
    holdTrend: number | null;
    tabCounts: Record<OrderTabKey, number>;
    dailySeries: OrderDailyStatDTO[];
    restockedReadyCount: number;
}
export type TrendGranularity = 'hour' | 'day' | 'month';
export interface TrendPointDTO {
    index: number;
    label: string;
    date: string;
    totalOrders: number;
    totalRevenue: number;
    pending: number;
    confirmed: number;
    processing: number;
    delivered: number;
    cancelled: number;
    confirmedAmount: number;
    cancelledAmount: number;
}
export interface TrendSeriesDTO {
    from: string;
    to: string;
    points: TrendPointDTO[];
}
export interface OrderTrendsDTO {
    granularity: TrendGranularity;
    current: TrendSeriesDTO;
    comparison: TrendSeriesDTO;
}
export interface BulkOrderResultDTO {
    orderId: string;
    success: boolean;
    error?: string;
}
export interface AbandonedCheckoutDTO {
    id: string;
    storeId: string;
    platform: 'shopify' | 'woocommerce' | 'zetsite';
    externalId: string;
    customerName: string | null;
    customerPhone: string | null;
    customerEmail: string | null;
    address: string | null;
    lineItems: OrderLineItemDTO[];
    subtotal: number;
    total: number;
    currency: string;
    reason: string;
    checkoutUrl: string | null;
    riskLabel: RiskLabel | null;
    riskSuccessRate: number | null;
    createdAt: string;
    updatedAt: string;
}
export interface AbandonedCheckoutStatsDTO {
    totalCount: number;
    totalValue: number;
    byPlatform: Record<'shopify' | 'woocommerce' | 'zetsite', number>;
}
export type MessagingProvider = 'facebook' | 'instagram';
export type SocialAccountStatus = 'connected' | 'error';
export interface SocialAccountDTO {
    id: string;
    provider: MessagingProvider;
    externalId: string;
    name: string;
    avatarUrl: string | null;
    status: SocialAccountStatus;
    connectedAt: string;
}
export type ConversationStatus = 'open' | 'closed';
export interface ConversationDTO {
    id: string;
    accountId: string;
    provider: MessagingProvider;
    accountName: string;
    participantId: string;
    participantName: string;
    participantAvatar: string | null;
    lastMessageAt: string;
    lastMessagePreview: string;
    unreadCount: number;
    status: ConversationStatus;
}
export type MessageDirection = 'in' | 'out';
export interface MessageDTO {
    id: string;
    conversationId: string;
    direction: MessageDirection;
    text: string;
    attachments: string[];
    sentAt: string;
}
export interface MessagingCapabilitiesDTO {
    metaAppConfigured: boolean;
}
export type AnalyticsCardKey = 'orderFunnel' | 'confirmationPerformance' | 'salesOverTime' | 'aovOverTime' | 'salesByStore' | 'topProducts' | 'fulfillmentTime' | 'courierPerformance' | 'deliveryZones' | 'cancelReasons' | 'holdReasons' | 'newVsReturning' | 'topCustomers' | 'rfmSegments' | 'riskSegments' | 'customersByZone' | 'grossProfitOverTime' | 'profitByProduct' | 'salesByPaymentMethod' | 'discountsOverTime' | 'codCashflow' | 'abcAnalysis' | 'sellThrough' | 'stockoutCancellations' | 'itemsBoughtTogether' | 'returnedProducts' | 'weeklyPatterns' | 'partialDeliveryRate' | 'channelPerformance' | 'inventoryAdjustments' | 'inventoryThroughput' | 'shippingAndTracking' | 'newCustomerRevenue' | 'netSalesOverTime' | 'profitByCourier' | 'profitByZone' | 'deadStock' | 'duplicateOrders' | 'courierReconciliation' | 'marketingRoas' | 'addressQuality' | 'slaBreach' | 'callOutcomes' | 'flagReasons' | 'rescheduleEffectiveness' | 'blocklistHitRate' | 'rtoLoss' | 'marginWaterfall' | 'cohortRetention' | 'productPerformance' | 'confirmedSalesOverTime' | 'paymentStatusBreakdown' | 'employeeActivity' | 'productCourierHistory' | 'dailyLeadQuantity' | 'codChangeLog' | 'handoverSales' | 'spamOrders' | 'courierHandoverReport' | 'orderReturnReport' | 'orderAgentUpsellPerformance';
export type AnalyticsCategory = 'Sales' | 'Orders' | 'Delivery' | 'Customers' | 'Finance' | 'Inventory';
export interface AnalyticsLayoutCardDTO {
    key: AnalyticsCardKey;
    hidden: boolean;
}
export interface AnalyticsLayoutDTO {
    cards: AnalyticsLayoutCardDTO[];
}
export interface MetricWithTrendDTO {
    value: number;
    trend: number | null;
}
export interface AnalyticsSummaryDTO {
    totalSales: MetricWithTrendDTO;
    adjustedTotalSales: MetricWithTrendDTO;
    totalOrders: MetricWithTrendDTO;
    aov: MetricWithTrendDTO;
    confirmationRate: MetricWithTrendDTO;
    adjustedConfirmationRate: MetricWithTrendDTO;
    deliveredRate: MetricWithTrendDTO;
    rtoRate: MetricWithTrendDTO;
    codOutstanding: MetricWithTrendDTO;
    grossProfitMargin: MetricWithTrendDTO;
}
export interface AnalyticsSeriesPointDTO {
    index: number;
    label: string;
    date: string;
    value: number;
}
export interface AnalyticsSeriesWindowDTO {
    from: string;
    to: string;
    points: AnalyticsSeriesPointDTO[];
}
export interface AnalyticsSeriesDTO {
    granularity: TrendGranularity;
    current: AnalyticsSeriesWindowDTO;
    comparison: AnalyticsSeriesWindowDTO;
    totalCurrent: number;
    totalComparison: number;
    trend: number | null;
}
export interface AnalyticsBreakdownRowDTO {
    key: string;
    label: string;
    count: number;
    value: number;
    percentage: number;
    cumulativePercentage: number;
    secondaryRate: number | null;
    secondaryValue: number | null;
    tertiaryValue: number | null;
}
export interface AnalyticsBreakdownDTO {
    totalCount: number;
    totalValue: number;
    rows: AnalyticsBreakdownRowDTO[];
}
export interface OrderFunnelStageDTO {
    stage: string;
    count: number;
    conversionFromPrevious: number | null;
    conversionFromStart: number;
}
export interface OrderFunnelDTO {
    totalEntered: number;
    stages: OrderFunnelStageDTO[];
}
export interface AgentPerformanceRowDTO {
    agent: string;
    confirmedCount: number;
    avgCallAttempts: number | null;
    avgTimeToConfirmMinutes: number | null;
    deliveredRate: number | null;
    rtoRate: number | null;
    compositeScore: number | null;
}
export interface ConfirmationPerformanceDTO {
    totalPending: number;
    totalConfirmed: number;
    confirmationRate: number | null;
    avgTimeToConfirmMinutes: number | null;
    avgTimeToFirstContactMinutes: number | null;
    avgCallAttempts: number | null;
    callAttemptsDistribution: {
        attempts: number;
        count: number;
    }[];
    byAgent: AgentPerformanceRowDTO[];
}
export interface NewVsReturningPointDTO {
    index: number;
    label: string;
    date: string;
    newCustomers: number;
    returningCustomers: number;
}
export interface NewVsReturningDTO {
    granularity: TrendGranularity;
    current: {
        from: string;
        to: string;
        points: NewVsReturningPointDTO[];
    };
    comparison: {
        from: string;
        to: string;
        points: NewVsReturningPointDTO[];
    };
}
export interface TopCustomerRowDTO {
    phone: string;
    name: string | null;
    orderCount: number;
    totalSpend: number;
    deliveredCount: number;
    successRate: number | null;
    lastOrderAt: string;
    isBlocked: boolean;
    segment: string | null;
    recencyDays: number | null;
}
export interface RepeatCustomersDTO {
    oneTimeCount: number;
    repeatCount: number;
    repeatRevenueShare: number | null;
    topCustomers: TopCustomerRowDTO[];
}
export interface RfmSegmentsDTO {
    segments: AnalyticsBreakdownDTO;
    customers: TopCustomerRowDTO[];
}
export interface CustomerRowDTO {
    phone: string;
    name: string | null;
    orderCount: number;
    totalSpend: number;
    deliveredRate: number | null;
    lastOrderAt: string;
    riskLabel: RiskLabel;
    segment: string;
    isBlocked: boolean;
}
export interface CustomerListSummaryDTO {
    totalCustomers: number;
    repeatCount: number;
    repeatRevenueShare: number | null;
    totalLifetimeValue: number;
}
export interface CustomerListDTO {
    rows: CustomerRowDTO[];
    summary: CustomerListSummaryDTO;
}
export interface CustomerOrderRowDTO {
    orderId: string;
    number: string;
    createdAt: string;
    stage: OrderStage;
    paymentStatus: OrderPaymentStatus;
    total: number;
}
export interface CustomerDetailDTO {
    phone: string;
    name: string | null;
    email: string | null;
    address: string | null;
    orderCount: number;
    totalSpend: number;
    deliveredRate: number | null;
    riskLabel: RiskLabel;
    segment: string;
    isBlocked: boolean;
    firstOrderAt: string;
    lastOrderAt: string;
    recentOrderId: string;
}
export interface ProductRankingRowDTO {
    productId: string;
    title: string;
    image: string | null;
    unitsSold: number;
    orderCount: number;
    revenue: number;
    cogs: number | null;
    grossProfit: number | null;
    marginPercent: number | null;
    returnRate: number | null;
}
export interface ProductRankingDTO {
    rows: ProductRankingRowDTO[];
}
export interface ProductPerformanceRowDTO {
    productId: string;
    title: string;
    image: string | null;
    orderCount: number;
    unitsOrdered: number;
    revenue: number;
    cancelledOrders: number;
    cancelledUnits: number;
    cancelRate: number | null;
    spamOrders: number;
    spamRate: number | null;
    duplicateOrders: number;
    duplicateRate: number | null;
    rtoOrders: number;
    rtoUnits: number;
    rtoRate: number | null;
    deliveredOrders: number;
    deliveredUnits: number;
    deliveredRate: number | null;
}
export interface ProductPerformanceDTO {
    rows: ProductPerformanceRowDTO[];
}
export interface EmployeeActivityRowDTO {
    agent: string;
    totalActions: number;
    confirmed: number;
    shipped: number;
    delivered: number;
    cancelled: number;
    holdResolved: number;
    callAttempts: number;
}
export interface EmployeeActivityDTO {
    rows: EmployeeActivityRowDTO[];
}
export interface OrderAgentUpsellPerformanceRowDTO {
    agent: string;
    upsellCount: number;
    itemsAdded: number;
    totalAmount: number;
    ordersUpsold: number;
}
export interface OrderAgentUpsellPerformanceDTO {
    rows: OrderAgentUpsellPerformanceRowDTO[];
}
export type CallCenterPresenceStatus = 'onCall' | 'available' | 'offline';
export interface CallCenterAgentDTO {
    email: string;
    role: TeamRole;
    status: CallCenterPresenceStatus;
    statusSince: string;
    statusDurationSeconds: number;
    callsToday: number;
    confirmedToday: number;
    failedToday: number;
    avgTimeToConfirmMinutes: number | null;
    isYou: boolean;
}
export interface CallCenterQueueItemDTO {
    orderId: string;
    number: string;
    customerName: string | null;
    customerPhone: string | null;
    total: number;
    callAttempts: number;
    waitingMinutes: number;
    lastOutcome: string | null;
    isPriorityCall: boolean;
    claimedBy: OrderClaimDTO;
    claimedAt: string | null;
}
export interface CallCenterHourlyVolumeDTO {
    hour: number;
    label: string;
    calls: number;
    confirmed: number;
}
export interface CallCenterLeaderboardEntryDTO {
    email: string;
    confirmedCount: number;
    avgTimeToConfirmMinutes: number | null;
    deliveredRate: number | null;
    compositeScore: number | null;
}
export interface CallCenterKpisDTO {
    callsToday: number;
    confirmedToday: number;
    failedToday: number;
    rescheduledToday: number;
    pendingQueueCount: number;
    confirmationRateToday: number | null;
    avgTimeToConfirmMinutesToday: number | null;
    avgTimeToFirstCallMinutesToday: number | null;
    slaBreachCount: number;
}
export interface CallCenterOverviewDTO {
    kpis: CallCenterKpisDTO;
    agents: CallCenterAgentDTO[];
    queue: CallCenterQueueItemDTO[];
    hourlyVolume: CallCenterHourlyVolumeDTO[];
    leaderboard: CallCenterLeaderboardEntryDTO[];
}
export interface ProductCourierHistoryRowDTO {
    productId: string;
    title: string;
    courierPartner: string;
    unitsShipped: number;
    deliveredRate: number | null;
    rtoRate: number | null;
}
export interface ProductCourierHistoryDTO {
    rows: ProductCourierHistoryRowDTO[];
}
export interface ItemPairRowDTO {
    productA: string;
    productB: string;
    pairCount: number;
}
export interface ItemsBoughtTogetherDTO {
    rows: ItemPairRowDTO[];
}
export interface WeeklyPatternCellDTO {
    dayOfWeek: number;
    hour: number;
    orderCount: number;
    revenue: number;
}
export interface WeeklyPatternDTO {
    cells: WeeklyPatternCellDTO[];
    maxOrderCount: number;
}
export interface SellThroughRowDTO {
    productId: string;
    title: string;
    unitsSoldPerDay: number;
    currentStock: number;
    daysOfInventory: number | null;
    percentageSold: number | null;
}
export interface SellThroughDTO {
    rows: SellThroughRowDTO[];
}
export interface FulfillmentTimeStageDTO {
    fromStage: string;
    toStage: string;
    avgHours: number | null;
    medianHours: number | null;
}
export interface FulfillmentTimeDTO {
    stages: FulfillmentTimeStageDTO[];
}
export interface CodCashflowDTO {
    outstanding: number;
    collected: number;
    avgDaysToCollect: number | null;
    series: AnalyticsSeriesDTO;
    collectedSeries: AnalyticsSeriesDTO;
}
export interface StockoutCancellationsDTO {
    series: AnalyticsSeriesDTO;
    topAffectedProducts: AnalyticsBreakdownRowDTO[];
}
export interface SpamOrdersDTO {
    totalOrders: number;
    spamOrders: number;
    spamRate: number | null;
    valueLost: number;
    series: AnalyticsSeriesDTO;
    topAffectedProducts: AnalyticsBreakdownRowDTO[];
}
export interface InventoryThroughputDTO {
    totalOrdered: number;
    totalReceived: number;
    totalShipped: number;
    uniqueSkus: number;
    totalInventoryValue: number;
}
export interface ShippingTrackingDTO {
    series: AnalyticsSeriesDTO;
    totalShippingFee: number;
    trackingIncludedRate: number | null;
}
export interface NewCustomerRevenuePointDTO {
    index: number;
    label: string;
    date: string;
    newRevenue: number;
    returningRevenue: number;
}
export interface NewCustomerRevenueDTO {
    granularity: TrendGranularity;
    current: {
        from: string;
        to: string;
        points: NewCustomerRevenuePointDTO[];
    };
    comparison: {
        from: string;
        to: string;
        points: NewCustomerRevenuePointDTO[];
    };
}
export interface DeadStockRowDTO {
    productId: string;
    title: string;
    currentStock: number;
    daysSinceLastSale: number | null;
    inventoryValue: number;
}
export interface DeadStockDTO {
    rows: DeadStockRowDTO[];
}
export interface DuplicateOrderGroupDTO {
    phone: string;
    customerName: string | null;
    date: string;
    orderCount: number;
    orderNumbers: string[];
    totalValue: number;
    confirmedOrderNumbers: string[];
}
export interface DuplicateOrdersDTO {
    groups: DuplicateOrderGroupDTO[];
    totalOrders: number;
    confirmedOrders: number;
    confirmationRate: number | null;
    series: AnalyticsSeriesDTO;
}
export interface CourierReconciliationRowDTO {
    provider: string;
    displayName: string;
    deliveredCodAmount: number;
    courierCharges: number;
    returnCharges: number;
    expectedReceivable: number;
    paid: number;
    due: number;
}
export interface CodAgingBucketDTO {
    label: string;
    count: number;
    value: number;
}
export interface CourierReconciliationDTO {
    rows: CourierReconciliationRowDTO[];
    aging: CodAgingBucketDTO[];
}
export interface CourierHandoverReportRowDTO {
    provider: string;
    displayName: string;
    manifestCount: number;
    parcelCount: number;
    itemCount: number;
    totalCodAmount: number;
    confirmedCount: number;
    pendingCount: number;
    avgConfirmHours: number | null;
}
export interface CourierHandoverReportDTO {
    totalManifests: number;
    totalParcels: number;
    totalCodAmount: number;
    pendingManifests: number;
    rows: CourierHandoverReportRowDTO[];
    aging: CodAgingBucketDTO[];
}
export interface MarketingRoasDTO {
    adSpend: number;
    netSales: number;
    grossProfit: number;
    roas: number | null;
    profitRoas: number | null;
    series: AnalyticsSeriesDTO;
}
export interface AddressQualityRowDTO {
    bucket: string;
    count: number;
    rtoRate: number | null;
}
export interface AddressQualityDTO {
    rows: AddressQualityRowDTO[];
}
export interface SlaBreachRowDTO {
    stage: string;
    thresholdHours: number;
    totalOrders: number;
    breachedCount: number;
    breachRate: number | null;
}
export interface SlaBreachDTO {
    rows: SlaBreachRowDTO[];
}
export interface HoldReasonsDTO {
    breakdown: AnalyticsBreakdownDTO;
    aging: CodAgingBucketDTO[];
}
export interface RtoLossDTO {
    totalLoss: number;
    breakdown: AnalyticsBreakdownDTO;
}
export interface OrderReturnReportDTO {
    totalCount: number;
    totalValue: number;
    returnRate: number | null;
    byStage: AnalyticsBreakdownDTO;
    byCourier: AnalyticsBreakdownDTO;
    byStore: AnalyticsBreakdownDTO;
}
export interface StockReportRowDTO {
    itemName: string;
    sku: string | null;
    size: string;
    color: string;
    quality: string;
    open: number;
    proSale: number;
    buyUnit: number;
    saleUnit: number;
    returnUnit: number;
    lossUnit: number;
    poReturn: number;
    close: number;
}
export interface StockReportDTO {
    warehouseName: string;
    rows: StockReportRowDTO[];
}
export interface CourierHandoverOrdersReportRowDTO {
    date: string;
    brand: string;
    customerName: string;
    orderNumber: string;
    courier: string;
    productName: string;
    productSku: string;
    qty: number;
    totalQty: number;
}
export interface CourierHandoverOrdersReportDTO {
    rows: CourierHandoverOrdersReportRowDTO[];
}
export interface CourierHandoverItemsReportRowDTO {
    itemName: string;
    sku: string | null;
    size: string;
    color: string;
    quality: string;
    unit: number;
}
export interface CourierHandoverItemsReportDTO {
    rows: CourierHandoverItemsReportRowDTO[];
}
export interface CourierHandoverFinancialReportRowDTO {
    date: string;
    brand: string;
    customerName: string;
    customerPhone: string;
    orderNumber: string;
    sku: string;
    price: number;
    qty: number;
    lineTotal: number;
    totalQty: number;
    subTotal: number;
    discount: number;
    totalAmount: number;
    advance: number;
    deliveryCharge: number;
    cod: number;
    courier: string;
}
export interface CourierHandoverFinancialReportDTO {
    rows: CourierHandoverFinancialReportRowDTO[];
}
export interface CourierReturnReportRowDTO {
    invoiceNo: string;
    itemName: string;
    sku: string;
    invoiceDate: string | null;
    returnReceivedDate: string | null;
    courier: string;
    quantity: number;
    itemPrice: number;
    itemDiscount: number;
    deliveryCharge: number;
    cod: number;
    status: string;
}
export interface CourierReturnReportDTO {
    rows: CourierReturnReportRowDTO[];
}
export interface AdvancePaymentReportRowDTO {
    invoiceDate: string;
    billDate: string;
    brand: string;
    customerName: string;
    customerPhone: string;
    orderNumber: string;
    totalAmountWithDiscount: number;
    deliveryCharge: number;
    totalReceivableAmount: number;
    advance: number;
    paymentChannel: string;
}
export interface AdvancePaymentReportDTO {
    rows: AdvancePaymentReportRowDTO[];
}
export interface ProductConfirmationReportRowDTO {
    productTitle: string;
    totalLead: number;
    totalRoLead: number;
    confirmed: number;
    holdAndPending: number;
    preOrder: number;
    confirmationPercent: number;
    confirmationCancel: number;
    delivered: number;
    inTransit: number;
}
export interface ProductConfirmationReportDTO {
    rows: ProductConfirmationReportRowDTO[];
}
export interface CancelledOrdersReportRowDTO {
    productTitle: string;
    fakeOrder: number;
    doubleOrder: number;
    fraudCustomer: number;
    noResponse: number;
    priceIssue: number;
    badCustomer: number;
    otherReasons: number;
    totalCancel: number;
}
export interface CancelledOrdersReportDTO {
    rows: CancelledOrdersReportRowDTO[];
}
export interface CourierHandoverStatusReportRowDTO {
    date: string;
    totalHandover: number;
    delivered: number;
    cancelReturn: number;
    partialDelivered: number;
    inTransit: number;
    successRate: number;
}
export interface CourierHandoverStatusReportDTO {
    rows: CourierHandoverStatusReportRowDTO[];
}
export interface CourierProductDeliveryReportRowDTO {
    productTitle: string;
    totalOrders: number;
    delivered: number;
    returned: number;
    cancelled: number;
    inTransit: number;
    totalCod: number;
    successRate: number;
    returnRate: number;
}
export interface CourierProductDeliveryReportDTO {
    rows: CourierProductDeliveryReportRowDTO[];
}
export interface ConfirmDateSaleProfitReportRowDTO {
    billDate: string | null;
    brand: string;
    billNumber: string;
    receiverName: string;
    courier: string;
    orderStatus: string;
    paidAmount: number;
    deliveryFeeBill: number;
    deliveryFeeCourier: number;
    deliveryFeeProfit: number;
    discountAmount: number;
    codAmount: number;
    saleAmount: number;
    buyAmount: number;
    totalProfitAmount: number;
}
export interface ConfirmDateSaleProfitReportDTO {
    rows: ConfirmDateSaleProfitReportRowDTO[];
}
export interface EmployeeBaseReportRowDTO {
    employee: string;
    assignOrder: number;
    assignUnit: number;
    confirmedOrder: number;
    confirmedUnit: number;
    orderCreatedOrder: number;
    orderCreatedUnit: number;
    holdOrder: number;
    holdUnit: number;
    preOrderOrder: number;
    preOrderUnit: number;
    confirmationCancelOrder: number;
    confirmationCancelUnit: number;
    inTransitOrder: number;
    inTransitUnit: number;
    deliveredOrder: number;
    deliveredUnit: number;
    deliveryCancelOrder: number;
    deliveryCancelUnit: number;
    partiallyDeliveredOrder: number;
    partiallyDeliveredUnit: number;
}
export interface EmployeeBaseReportDTO {
    rows: EmployeeBaseReportRowDTO[];
}
export interface DistrictSalesReportRowDTO {
    district: string;
    orderCount: number;
    revenue: number;
    delivered: number;
    rtoReturned: number;
    rtoRate: number | null;
}
export interface DistrictSalesReportDTO {
    rows: DistrictSalesReportRowDTO[];
}
export interface PurchaseReportRowDTO {
    billDate: string;
    supplierName: string;
    billNumber: string;
    items: number;
    totalUnit: number;
    billAmount: number;
    remark: string;
}
export interface PurchaseReportDTO {
    rows: PurchaseReportRowDTO[];
}
export interface PurchaseItemDetailsReportRowDTO {
    poNumber: string;
    date: string;
    supplier: string;
    itemName: string;
    sku: string | null;
    unit: number;
    unitPrice: number;
    lineTotal: number;
}
export interface PurchaseItemDetailsReportDTO {
    rows: PurchaseItemDetailsReportRowDTO[];
}
export interface SupplierLedgerReportRowDTO {
    date: string;
    docNo: string;
    type: string;
    remark: string;
    debit: number;
    credit: number;
    balance: number;
}
export interface SupplierLedgerReportDTO {
    supplierName: string;
    rows: SupplierLedgerReportRowDTO[];
}
export interface ExpenseReportRowDTO {
    date: string;
    category: string;
    remark: string;
    amount: number;
}
export interface ExpenseReportDTO {
    rows: ExpenseReportRowDTO[];
}
export interface IncomeExpenseReportRowDTO {
    label: string;
    amount: number | null;
    kind: 'section' | 'item' | 'summary';
}
export interface IncomeExpenseReportDTO {
    rows: IncomeExpenseReportRowDTO[];
}
export interface CourierReconciliationReportRowDTO {
    provider: string;
    displayName: string;
    deliveredCodAmount: number;
    courierCharges: number;
    returnCharges: number;
    expectedReceivable: number;
    paid: number;
    due: number;
}
export interface CourierReconciliationReportDTO {
    rows: CourierReconciliationReportRowDTO[];
}
export interface CodChangeLogReportRowDTO {
    date: string;
    orderNumber: string;
    changedBy: string;
    oldAmount: number;
    newAmount: number;
    delta: number;
}
export interface CodChangeLogReportDTO {
    rows: CodChangeLogReportRowDTO[];
}
export interface InventoryAdjustmentReportRowDTO {
    date: string;
    itemName: string;
    sku: string | null;
    warehouseName: string;
    reason: string;
    quantity: number;
    value: number;
    note: string;
    recordedBy: string;
}
export interface InventoryAdjustmentReportDTO {
    rows: InventoryAdjustmentReportRowDTO[];
}
export interface MarginWaterfallStepDTO {
    label: string;
    value: number;
}
export interface MarginWaterfallDTO {
    steps: MarginWaterfallStepDTO[];
    netProfit: number;
}
export interface CohortRetentionRowDTO {
    cohortMonth: string;
    newCustomers: number;
    retained30d: number | null;
    retained60d: number | null;
    retained90d: number | null;
}
export interface CohortRetentionDTO {
    rows: CohortRetentionRowDTO[];
}
export interface BlocklistHitRateDTO {
    totalOrders: number;
    blockedHits: number;
    hitRate: number | null;
    valueBlocked: number;
    series: AnalyticsSeriesDTO;
}
export interface RescheduleEffectivenessDTO {
    totalRescheduled: number;
    convertedCount: number;
    conversionRate: number | null;
    breakdown: AnalyticsBreakdownDTO;
}
export type AdChannel = 'Meta' | 'TikTok' | 'Google' | 'Other';
export interface AdCostEntryDTO {
    id: string;
    productId: string;
    productTitle: string;
    channel: AdChannel;
    amount: number;
    date: string;
    note: string | null;
    createdBy: string | null;
    createdAt: string;
}
export interface AdPerformanceProductRowDTO {
    productId: string;
    productTitle: string;
    spend: number;
    confirmedOrders: number;
    deliveredOrders: number;
    cpa: number | null;
    costPerDelivered: number | null;
    revenue: number;
    roas: number | null;
}
export interface AdPerformanceSummaryDTO {
    totalSpend: number;
    totalConfirmedOrders: number;
    totalDeliveredOrders: number;
    blendedCpa: number | null;
    blendedCostPerDelivered: number | null;
}
export interface AdPerformanceChannelSpendDTO {
    channel: AdChannel;
    spend: number;
}
export interface AdPerformanceReportDTO {
    summary: AdPerformanceSummaryDTO;
    byProduct: AdPerformanceProductRowDTO[];
    byChannel: AdPerformanceChannelSpendDTO[];
}
export type AdAccountPlatform = 'meta' | 'tiktok' | 'google';
export type AdAccountStatus = 'connected' | 'error';
export interface AdAccountDTO {
    id: string;
    platform: AdAccountPlatform;
    externalAccountId: string;
    displayName: string;
    status: AdAccountStatus;
    lastSyncedAt: string | null;
    createdAt: string;
}
export interface AdCreativeAssetDTO {
    id: string;
    type: 'image' | 'video';
    url: string;
    fileName: string;
    mimeType: string;
    width: number | null;
    height: number | null;
    durationSeconds: number | null;
    createdAt: string;
}
export type AdCampaignGoal = 'maximize_conversions' | 'maximize_value';
export type AdCampaignPlatformStatus = 'pending' | 'creating' | 'paused' | 'active' | 'failed';
export interface AdCampaignPlatformStatusDTO {
    adAccountId: string;
    status: AdCampaignPlatformStatus;
    externalCampaignId: string | null;
    error: string | null;
    updatedAt: string;
}
export interface AdCampaignDTO {
    id: string;
    name: string;
    productId: string | null;
    productTitle: string | null;
    destinationUrl: string;
    goal: AdCampaignGoal;
    budgetAmount: number;
    budgetType: 'daily' | 'total';
    assetIds: string[];
    headlines: string[];
    descriptions: string[];
    primaryText: string;
    platforms: {
        meta: AdCampaignPlatformStatusDTO | null;
        google: AdCampaignPlatformStatusDTO | null;
        tiktok: AdCampaignPlatformStatusDTO | null;
    };
    createdBy: string | null;
    createdAt: string;
}
export interface CreateAdCampaignPayload {
    productId?: string;
    productTitle?: string;
    destinationUrl: string;
    goal: AdCampaignGoal;
    budgetAmount: number;
    budgetType: 'daily' | 'total';
    assetIds: string[];
    headlines: string[];
    descriptions: string[];
    primaryText: string;
    platforms: AdAccountPlatform[];
    googleMarketingImageAssetId?: string;
    googleSquareImageAssetId?: string;
    googleLogoAssetId?: string;
    businessName?: string;
}
export type HrmEmployeeStatus = 'active' | 'onLeave' | 'suspended' | 'terminated';
export interface HrmDepartmentDTO {
    id: string;
    name: string;
    description: string | null;
    employeeCount: number;
    createdAt: string;
}
export interface HrmEmployeeDTO {
    id: string;
    employeeCode: string;
    name: string;
    email: string | null;
    phone: string | null;
    departmentId: string | null;
    departmentName: string | null;
    shiftId: string | null;
    shiftName: string | null;
    shiftStartTime: string | null;
    shiftEndTime: string | null;
    designation: string;
    status: HrmEmployeeStatus;
    joinDate: string;
    monthlySalary: number;
    address: string | null;
    emergencyContact: string | null;
    notes: string | null;
    hasPin: boolean;
    createdAt: string;
    updatedAt: string;
}
export type HrmAttendanceStatus = 'present' | 'absent' | 'late' | 'halfDay' | 'onLeave';
export type HrmAttendanceSource = 'manual' | 'pin' | 'biometric';
export interface HrmBreakDTO {
    start: string;
    end: string | null;
}
export interface HrmAttendanceDTO {
    id: string;
    employeeId: string;
    employeeName: string;
    date: string;
    status: HrmAttendanceStatus;
    checkIn: string | null;
    checkOut: string | null;
    breaks: HrmBreakDTO[];
    hoursWorked: number | null;
    note: string | null;
    source: HrmAttendanceSource | null;
}
export type HrmPunchState = 'notCheckedIn' | 'checkedIn' | 'onBreak' | 'checkedOut';
export type HrmPunchAction = 'checkIn' | 'breakStart' | 'breakEnd' | 'checkOut';
export interface HrmPublicEmployeeDTO {
    id: string;
    name: string;
    employeeCode: string;
}
export interface HrmPunchStatusDTO {
    employeeId: string;
    employeeName: string;
    date: string;
    state: HrmPunchState;
    checkIn: string | null;
    checkOut: string | null;
    breaks: HrmBreakDTO[];
}
export type HrmLeaveType = 'sick' | 'casual' | 'annual' | 'unpaid' | 'other';
export type HrmLeaveStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';
export interface HrmLeaveRequestDTO {
    id: string;
    employeeId: string;
    employeeName: string;
    type: HrmLeaveType;
    fromDate: string;
    toDate: string;
    days: number;
    reason: string;
    status: HrmLeaveStatus;
    decidedBy: string | null;
    decidedAt: string | null;
    createdAt: string;
}
export type HrmPayrollStatus = 'draft' | 'paid';
export interface HrmPayrollDTO {
    id: string;
    employeeId: string;
    employeeName: string;
    month: string;
    baseSalary: number;
    bonus: number;
    deductions: number;
    unpaidLeaveDays: number;
    overtimeHours: number;
    overtimePay: number;
    undertimeHours: number;
    undertimeDeduction: number;
    netPay: number;
    status: HrmPayrollStatus;
    paidAt: string | null;
    generatedAt: string;
}
export interface HrmDashboardDTO {
    totalEmployees: number;
    activeEmployees: number;
    presentToday: number;
    absentToday: number;
    onLeaveToday: number;
    pendingLeaveRequests: number;
    departmentBreakdown: {
        departmentName: string;
        count: number;
    }[];
    monthlyPayrollTotal: number;
}
export interface HrmSettingsDTO {
    officeStartTime: string;
    officeEndTime: string;
    weeklyOffDays: number[];
    overtimeMultiplier: number;
    workingDaysPerMonth: number;
    payrollNotes: string;
    multiShift: boolean;
    onboardedAt: string | null;
    updatedAt: string;
}
export type HrmSettingsInput = Partial<Omit<HrmSettingsDTO, 'updatedAt' | 'onboardedAt'>> & {
    markOnboarded?: boolean;
};
export interface HrmShiftDTO {
    id: string;
    name: string;
    startTime: string;
    endTime: string;
    createdAt: string;
}
export declare const HRM_SHIFT_PRESETS: readonly ["Morning Shift", "Day Shift", "Evening Shift", "Night Shift"];
export declare const HRM_DEPARTMENT_PRESETS: readonly ["Sales", "Marketing", "Warehouse Operations", "Customer Support", "Finance & Accounts", "Human Resources", "IT", "Delivery & Logistics", "Procurement", "Management"];
