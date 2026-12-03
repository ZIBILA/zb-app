import { shopifyDiscountCodes, totalAfterStoreCredit } from '@/lib/order-totals';
import prisma from '@/lib/db';
import { createOrder, findShopifyOrderByInternalNumber, findShopifyOrderForDedupe, fetchOrder } from '@/lib/shopify-admin';
import { normalizeOrderShippingAddress } from '@/lib/order-shipping-address';
import { toE164 } from '@/lib/shopify-phone';
import { normalizeVariantId } from '@/lib/snap/catalog-id';
import { INV_DEDUCTED_TAG, withInventoryTag } from '@/lib/inventoryPolicy';
import {
  resolveShopifyCustomerIdentity,
  classifyShopifySyncError,
  isContactConflictError,
  isInventoryReservationError,
} from '@/lib/services/shopifyCustomerIdentity';

export interface SyncOptions {
  extraTags?: string[];
  preserveAppTags?: boolean;
}

export interface SyncResult {
  success: boolean;
  shopifyOrderId?: string;
  shopifyOrderName?: string;
  error?: string;
  skippedDuplicate?: boolean;
  skippedUnpaid?: boolean;
}

/** Only these payment statuses may create a Shopify order. */
export const SHOPIFY_SYNC_PAID_STATUSES = [
  'paid',
  'cod_upfront_paid',
  'partially_paid',
  'PAID',
  'COD_UPFRONT_PAID',
  'PARTIALLY_PAID',
] as const;

export function isShopifySyncEligiblePaymentStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  return (SHOPIFY_SYNC_PAID_STATUSES as readonly string[]).includes(status);
}

export interface PullSyncResult {
  success: boolean;
  order?: any;
  webStoreOrder?: any;
  trackingNumber?: string | null;
  trackingUrl?: string | null;
  courier?: string | null;
  deliveryStatus?: string;
  fulfillmentStatus?: string;
  error?: string;
}

/**
 * Syncs a local Order to Shopify Admin API.
 * 
 * Guarantees:
 * - Payment gate: only paid / cod_upfront_paid / partially_paid create Shopify orders.
 * - Atomic compare-and-set claim on shopifySyncStatus ('syncing') to prevent concurrent duplicate syncs.
 * - Stale claim auto-recovery (> 5 minutes).
 * - Pre-creation existence check in Shopify (findShopifyOrderByInternalNumber) to prevent re-creation.
 * - Shopify-side idempotency key via universal internalOrderNumber.
 * - Always releases the 'syncing' lock in finally (synced on success, failed on error).
 */
export async function syncOrderToShopify(orderId: string, options?: SyncOptions): Promise<SyncResult> {
  // 1. Fast path: check if already synced (real numeric id)
  const existing = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      shopifyOrderId: true,
      shopifyOrderName: true,
      shopifySyncStatus: true,
      paymentStatus: true,
    },
  });

  if (!existing) {
    return { success: false, error: `Order ${orderId} not found` };
  }

  if (existing.shopifyOrderId && /^\d+$/.test(String(existing.shopifyOrderId))) {
    if (existing.shopifySyncStatus !== 'synced') {
      // The order is in Shopify but the status says otherwise (e.g. /complete ran
      // after a webhook-first sync and reset it to 'pending'): repair the flag.
      await prisma.order.update({
        where: { id: orderId },
        data: { shopifySyncStatus: 'synced', shopifySyncError: null },
      }).catch(() => {});
    }
    return {
      success: true,
      shopifyOrderId: existing.shopifyOrderId,
      shopifyOrderName: existing.shopifyOrderName || undefined,
    };
  }

  // Block Razorpay webhook recovery placeholders from creating Shopify orders
  // until checkout/complete (or admin) replaces items + real address.
  const reviewGate = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      shopifySyncStatus: true,
      tags: true,
      items: { select: { sku: true }, take: 5 },
    },
  });
  const adminReleased = (reviewGate?.tags || '').includes('amount_verified');
  const isRecoveryPlaceholder =
    (reviewGate?.shopifySyncStatus === 'needs_review' && !adminReleased) ||
    (reviewGate?.tags || '').includes('RazorpayRecovery') ||
    (reviewGate?.items || []).some((i: { sku: string | null }) => i.sku === 'WEBHOOK-RECOVERED-PLACEHOLDER');
  if (isRecoveryPlaceholder) {
    console.warn(
      `[ShopifyOrderSync] Skipping order ${orderId}: Razorpay recovery placeholder (needs real items/address)`
    );
    return {
      success: false,
      error: 'Skipping Shopify sync: Razorpay recovery placeholder pending review',
    };
  }

  // Gate: the goods must be covered by the money Razorpay actually captured. The
  // comparison uses the live Razorpay payment, never an order field the app can write.
  // A prepaid order whose items (unit price × qty − discount − credits) are worth more
  // than what was captured is held for review and NOT pushed to Shopify.
  // An admin who has verified the order adds the `amount_verified` tag to release it.
  {
    const payGate = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        paymentMethod: true,
        paymentStatus: true,
        totalPrice: true,
        currency: true,
        discountAmount: true,
        storeCreditAmount: true,
        razorpayPaymentId: true,
        tags: true,
        items: { select: { price: true, quantity: true } },
      },
    });
    const gateIsCod =
      (payGate?.paymentMethod || '').toLowerCase().includes('cod') ||
      (payGate?.tags || '').toLowerCase().includes('cod');
    if (payGate && !gateIsCod && !(payGate.tags || '').includes('amount_verified')) {
      const { itemsPayableRupees, capturedAmountCheck } = await import('@/lib/razorpay-webhook-events');
      const itemsPayable = itemsPayableRupees(payGate);
      let heldReason: string | null = null;

      if (itemsPayable !== null && itemsPayable > 0) {
        if (payGate.razorpayPaymentId) {
          try {
            const { resolveRazorpayCredentials } = await import('@/lib/razorpay-credentials');
            const { fetchCapturedPayment } = await import('@/lib/razorpay-payment');
            const creds = await resolveRazorpayCredentials();
            const payment = await fetchCapturedPayment(payGate.razorpayPaymentId, {
              key_id: creds.key_id.trim(),
              key_secret: creds.key_secret.trim(),
            });
            const check = capturedAmountCheck(payment, payGate, { isCod: false, codUpfrontRupees: 0 });
            if (check.underpaid) {
              heldReason = `Items worth ₹${check.expectedRupees.toFixed(2)} but Razorpay captured only ₹${check.capturedRupees.toFixed(2)}`;
            }
          } catch (payErr: any) {
            // Cannot prove the amount: do not create the order now; the retry cron tries again.
            console.error(`[ShopifyOrderSync] ${orderId}: could not verify captured amount: ${payErr?.message}`);
            return { success: false, error: 'Skipping Shopify sync: captured amount could not be verified (will retry)' };
          }
        } else if (itemsPayable > (Number(payGate.totalPrice) || 0) + 1) {
          heldReason = `Items worth ₹${itemsPayable.toFixed(2)} but order total is ₹${(Number(payGate.totalPrice) || 0).toFixed(2)}`;
        }
      }

      if (heldReason) {
        const msg = `${heldReason} — held for review`;
        console.error(`[ShopifyOrderSync] Payment/items mismatch for ${orderId}: ${msg}`);
        await prisma.order.update({
          where: { id: orderId },
          data: {
            shopifySyncStatus: 'needs_review',
            shopifySyncError: msg,
            tags: [payGate.tags, 'amount_mismatch', 'needs_review'].filter(Boolean).join(', '),
          },
        }).catch(() => {});
        return { success: false, error: `Skipping Shopify sync: ${msg}` };
      }
    }
  }

  // Gate: never create Shopify orders for unpaid / abandoned checkouts
  if (!isShopifySyncEligiblePaymentStatus(existing.paymentStatus)) {
    console.log(
      `[ShopifyOrderSync] Skipping order ${orderId}: paymentStatus=${existing.paymentStatus} (not paid)`
    );
    return {
      success: false,
      error: `Skipping Shopify sync: payment not confirmed (${existing.paymentStatus || 'unknown'})`,
      skippedUnpaid: true,
    };
  }

  // 2. ATOMIC CLAIM: Only one caller can flip status -> 'syncing' while unsynced.
  // Treat null / local_ / app_pending_ ids as unsynced. Stale 'syncing' (>5 min) can be reclaimed.
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
  const claim = await prisma.order.updateMany({
    where: {
      id: orderId,
      AND: [
        {
          OR: [
            { shopifyOrderId: null },
            { shopifyOrderId: { startsWith: 'local_' } },
            { shopifyOrderId: { startsWith: 'app_pending_' } },
          ],
        },
        {
          OR: [
            { shopifySyncStatus: { not: 'syncing' } },
            { updatedAt: { lt: fiveMinutesAgo } },
          ],
        },
      ],
    },
    data: {
      shopifyOrderId: null,
      shopifySyncStatus: 'syncing',
      shopifySyncError: null,
    },
  });

  if (claim.count === 0) {
    // Another process is syncing (or just finished). Re-read to return winner's result if done.
    const after = await prisma.order.findUnique({
      where: { id: orderId },
      select: { shopifyOrderId: true, shopifyOrderName: true },
    });
    if (after?.shopifyOrderId && /^\d+$/.test(String(after.shopifyOrderId))) {
      return {
        success: true,
        shopifyOrderId: after.shopifyOrderId,
        shopifyOrderName: after.shopifyOrderName || undefined,
      };
    }
    return {
      success: false,
      error: 'Order sync already in progress (claimed by another process)',
      skippedDuplicate: true,
    };
  }

  // 3. We won the atomic claim. Proceed to build payload and sync.
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        customer: true,
      },
    });

    if (!order) {
      throw new Error(`Order ${orderId} not found after claiming`);
    }

    // Re-check payment after claim (status may have changed)
    if (!isShopifySyncEligiblePaymentStatus(order.paymentStatus)) {
      await prisma.order.update({
        where: { id: orderId },
        data: {
          shopifySyncStatus: 'pending',
          shopifySyncError: `Payment not confirmed (${order.paymentStatus || 'unknown'})`,
        },
      });
      return {
        success: false,
        error: `Skipping Shopify sync: payment not confirmed (${order.paymentStatus || 'unknown'})`,
        skippedUnpaid: true,
      };
    }

    const universalOrderNumber = order.internalOrderNumber || `ZB${order.id.slice(-6).toUpperCase()}`;

    // 4. FIX 4: Pre-create existence check in Shopify (self-heal linking)
    const existingShopifyOrder = await findShopifyOrderForDedupe(universalOrderNumber);
    if (existingShopifyOrder && existingShopifyOrder.id) {
      const foundShopifyOrderId = String(existingShopifyOrder.id);
      const foundShopifyOrderName = existingShopifyOrder.name || null;

      await prisma.order.update({
        where: { id: order.id },
        data: {
          shopifyOrderId: foundShopifyOrderId,
          shopifyOrderName: foundShopifyOrderName,
          shopifySyncStatus: 'synced',
          shopifySyncError: null,
        },
      });

      console.log(`[ShopifyOrderSync] Self-healed & linked pre-existing Shopify order ${foundShopifyOrderName || foundShopifyOrderId} for order ${order.id} (${universalOrderNumber})`);

      return {
        success: true,
        shopifyOrderId: foundShopifyOrderId,
        shopifyOrderName: foundShopifyOrderName || undefined,
      };
    }

    const isCod = (order.paymentMethod || '').toLowerCase().trim() === 'cod' ||
      order.paymentStatus === 'partially_paid' ||
      order.paymentStatus === 'cod_upfront_paid' ||
      (order.tags || '').toLowerCase().includes('cod');

    const isApp = order.orderType === 'APP' ||
      (order.tags || '').includes('AppOrder') ||
      (order.tags || '').includes('MobileApp') ||
      Boolean(options?.preserveAppTags);

    // WebStoreOrder often has the best customerName / phone / address when Order JSON is sparse or alias-mismatched
    let webStoreOrder: {
      customerName: string;
      customerPhone: string;
      customerEmail: string;
      shippingAddress: unknown;
      codUpfrontPaid: unknown;
      codUpfrontPaymentId: string | null;
      razorpayPaymentId: string | null;
    } | null = null;
    try {
      webStoreOrder = await prisma.webStoreOrder.findFirst({
        where: {
          OR: [
            ...(order.razorpayOrderId ? [{ razorpayOrderId: order.razorpayOrderId }] : []),
            ...(order.internalOrderNumber ? [{ orderNumber: order.internalOrderNumber }] : []),
          ],
        },
        select: {
          customerName: true,
          customerPhone: true,
          customerEmail: true,
          shippingAddress: true,
          codUpfrontPaid: true,
          codUpfrontPaymentId: true,
          razorpayPaymentId: true,
        },
      });
    } catch {
      webStoreOrder = null;
    }

    const shippingAddress = normalizeOrderShippingAddress(
      order.shippingAddress || webStoreOrder?.shippingAddress,
      {
        name: order.customer?.name || webStoreOrder?.customerName,
        phone: order.customer?.phone || webStoreOrder?.customerPhone,
        email: order.customer?.email || webStoreOrder?.customerEmail,
      }
    );

    // Resolve the Shopify customer and which contact fields may ride on the order.
    // Sending a checkout email/phone that belongs to a different Shopify customer
    // than `customer.id` is rejected by Shopify (422 "has already been taken").
    const checkoutCustomerName = shippingAddress.name || order.customer?.name || webStoreOrder?.customerName || 'Customer';
    const checkoutEmailRaw = (shippingAddress.email || order.customer?.email || webStoreOrder?.customerEmail || '').trim();
    const checkoutPhoneRaw = shippingAddress.phone || order.customer?.phone || webStoreOrder?.customerPhone || '';
    const identity = await resolveShopifyCustomerIdentity({
      localShopifyId: order.customer?.shopifyId,
      email: checkoutEmailRaw,
      phone: checkoutPhoneRaw,
      name: checkoutCustomerName,
    });
    const shopifyCustomerId = identity.shopifyCustomerId;
    if (identity.trail.length) {
      console.log(`[ShopifyOrderSync] ${order.id}: customer identity — ${identity.trail.join(' | ')}`);
    }
    if (
      shopifyCustomerId &&
      order.customerId &&
      String(order.customer?.shopifyId || '') !== shopifyCustomerId
    ) {
      await prisma.customer.update({
        where: { id: order.customerId },
        data: { shopifyId: shopifyCustomerId },
      }).catch(() => {});
    }

    // Format line items — collapse duplicate variant rows so Shopify never gets ×2 from two qty-1 lines
    const rawLineItems = (order.items || []).map((item: any) => {
      const sku = item.sku || '';
      const m = sku.match(/variant:(\d+)/i);
      const qty = Math.max(1, Number(item.quantity) || 1);
      // Stored OrderItem.variantId (Shopify backend variant id = feed.xml g:id) is
      // authoritative; SKU parsing below is only the legacy fallback.
      const storedVariantId = normalizeVariantId(item.variantId);
      if (storedVariantId) {
        return {
          variant_id: parseInt(storedVariantId, 10),
          quantity: qty,
        };
      }
      if (m?.[1]) {
        return {
          variant_id: parseInt(m[1], 10),
          quantity: qty,
        };
      }

      const rawId = sku.split('/').pop() || '';
      if (/^\d+$/.test(rawId)) {
        return {
          variant_id: parseInt(rawId, 10),
          quantity: qty,
        };
      }

      return {
        title: item.title,
        quantity: qty,
        price: Number(item.price || 0).toFixed(2),
        requires_shipping: true,
      };
    });

    const shopifyLineItems: any[] = [];
    for (const li of rawLineItems) {
      if (li.variant_id) {
        const existing = shopifyLineItems.find((x) => x.variant_id === li.variant_id);
        if (existing) {
          existing.quantity += li.quantity;
          continue;
        }
      }
      shopifyLineItems.push({ ...li });
    }

    const lineSubtotal = (order.items || []).reduce(
      (sum: number, item: any) => sum + Number(item.price || 0) * Math.max(1, Number(item.quantity) || 1),
      0
    );
    const discount = Number((order as any).discountAmount || 0);
    const expectedPaid = Math.max(0, lineSubtotal - discount - Number((order as any).storeCreditAmount || 0));
    const storedTotal = Number(order.totalPrice || 0);
    if (lineSubtotal > 0 && storedTotal > 0 && Math.abs(expectedPaid - storedTotal) > 1) {
      console.error(
        `[ShopifyOrderSync] Line/total mismatch for ${order.id}: lines≈₹${expectedPaid.toFixed(2)} vs totalPrice=₹${storedTotal.toFixed(2)} (items=${JSON.stringify(
          (order.items || []).map((i: any) => ({ title: i.title, qty: i.quantity, price: i.price }))
        )})`
      );
    }

    const parsedCustomerId = shopifyCustomerId && /^\d+$/.test(shopifyCustomerId)
      ? parseInt(shopifyCustomerId, 10)
      : null;

    const { resolveStoredCodUpfrontPaid, getCodBalanceDue, DEFAULT_COD_UPFRONT_AMOUNT } = await import('@/lib/cod-upfront');
    // Prefer amount locked at payment time — never invent ₹99 without a Razorpay pay_ id
    const codUpfrontPaid = resolveStoredCodUpfrontPaid({
      storedPaid:
        Number((order as any).codUpfrontPaid) ||
        Number(webStoreOrder?.codUpfrontPaid) ||
        0,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
      tags: order.tags,
      note: order.note,
      paymentId:
        (order as any).codUpfrontPaymentId ||
        order.razorpayPaymentId ||
        webStoreOrder?.codUpfrontPaymentId ||
        webStoreOrder?.razorpayPaymentId ||
        null,
      configuredFallback: DEFAULT_COD_UPFRONT_AMOUNT,
    });
    if (isCod && codUpfrontPaid <= 0) {
      console.error(
        `[ShopifyOrderSync] Refusing COD sync for ${order.id}: no verified upfront payment id`
      );
      await prisma.order.update({
        where: { id: order.id },
        data: {
          shopifySyncStatus: 'failed',
          shopifySyncError: 'COD upfront payment not verified on Razorpay — cannot sync',
        },
      });
      return {
        success: false,
        error: 'Skipping Shopify sync: COD upfront payment not verified',
      };
    }
    const codBalanceDue = getCodBalanceDue(order.totalPrice || 0, codUpfrontPaid);
    const resolvedMethodTag = isCod ? 'COD' : 'Prepaid, Razorpay';
    const emailToUse = identity.orderEmail || '';

    // Build consolidated tags
    const mergedTags = new Set<string>();
    const baseSource = isApp ? 'AppOrder, MobileApp' : 'WebStoreOrder, WebStore';
    baseSource.split(',').map(t => t.trim()).filter(Boolean).forEach(t => mergedTags.add(t));
    resolvedMethodTag.split(',').map(t => t.trim()).filter(Boolean).forEach(t => mergedTags.add(t));
    mergedTags.add(`zb-order-${universalOrderNumber}`);
    mergedTags.add(`zb_uid:${universalOrderNumber}`);
    mergedTags.add(INV_DEDUCTED_TAG);

    if (order.status === 'approved' || options?.preserveAppTags) {
      mergedTags.add('Approved');
    }
    if (options?.extraTags) {
      options.extraTags.forEach((t: string) => mergedTags.add(t));
    }
    if (order.tags) {
      order.tags.split(',').map((t: string) => t.trim()).filter(Boolean).forEach((t: string) => {
        if (!t.startsWith('zb-order-') && !t.startsWith('zb_uid:')) {
          mergedTags.add(t);
        }
      });
    }

    const isPaidLocally =
      order.paymentStatus === 'paid' ||
      order.paymentStatus === 'cod_upfront_paid' ||
      order.paymentStatus === 'partially_paid';
    const orderTotal = Number(order.totalPrice || 0);
    const isZeroPaidOrder = isPaidLocally && orderTotal <= 0.009;
    // ₹0 paid (100% coupon / store credit) must be created as paid on Shopify or
    // Shopify auto-cancels the unpaid mirror and webhooks used to flip local status.
    const shopifyFinancialStatus = isCod
      ? 'partially_paid'
      : isPaidLocally
        ? 'paid'
        : 'pending';
    const paymentMethodLabel = isCod
      ? 'COD'
      : isZeroPaidOrder
        ? (order.discountCode ? 'COUPON' : order.paymentMethod || 'STORE_CREDIT')
        : 'PREPAID';

    const shopifyOrderPayload: any = {
      line_items: shopifyLineItems,
      ...(emailToUse && emailToUse.includes('@') ? { email: emailToUse } : {}),
      send_receipt: false,
      send_fulfillment_receipt: false,
      inventory_behaviour: 'decrement_obeying_policy',
      financial_status: shopifyFinancialStatus,
      note: isCod
        ? `COD Order from ${isApp ? 'Mobile App' : 'Web Store'} - ₹${codUpfrontPaid} upfront fee paid via Razorpay (Payment ID: ${order.razorpayPaymentId || 'N/A'}) | InternalOrderId: ${order.id}`
        : isZeroPaidOrder
          ? `₹0 paid order from ${isApp ? 'Mobile App' : 'Web Store'} (${paymentMethodLabel}${order.discountCode ? `: ${order.discountCode}` : ''}) | InternalOrderId: ${order.id}`
          : `Paid via Razorpay from ${isApp ? 'Mobile App' : 'Web Store'} (Payment ID: ${order.razorpayPaymentId || 'N/A'}) | InternalOrderId: ${order.id}`,
      tags: Array.from(mergedTags).join(', '),
      note_attributes: [
        { name: 'internal_order_number', value: universalOrderNumber },
        { name: 'payment_method', value: paymentMethodLabel },
        { name: 'razorpay_payment_id', value: order.razorpayPaymentId || '' },
        ...(isCod ? [
          { name: 'cod_upfront_fee', value: String(codUpfrontPaid) },
          { name: 'cod_balance_due', value: codBalanceDue.toFixed(2) },
        ] : []),
        ...(isZeroPaidOrder && order.discountCode
          ? [{ name: 'discount_code', value: String(order.discountCode) }]
          : []),
        ...identity.noteAttributes,
      ],
      total_tax: 0,
      currency: order.currency || 'INR',
    };

    if (
      shippingAddress.name ||
      shippingAddress.address1 ||
      shippingAddress.city ||
      shippingAddress.zip ||
      shippingAddress.phone
    ) {
      const nameParts = String(
        shippingAddress.name || order.customer?.name || webStoreOrder?.customerName || 'Customer'
      )
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const addrPhone = toE164(
        shippingAddress.phone ||
        order.customer?.phone ||
        webStoreOrder?.customerPhone
      );
      const addrPayload = {
        first_name: nameParts[0] || 'Customer',
        last_name: nameParts.slice(1).join(' ') || '.',
        address1: shippingAddress.address1 || 'Address pending',
        ...(shippingAddress.address2 ? { address2: shippingAddress.address2 } : {}),
        city: shippingAddress.city || '',
        province: shippingAddress.province || '',
        zip: shippingAddress.zip || '',
        country: shippingAddress.country || 'India',
        ...(addrPhone ? { phone: addrPhone } : {}),
      };
      shopifyOrderPayload.shipping_address = addrPayload;
      shopifyOrderPayload.billing_address = addrPayload;
    }

    if (identity.orderPhone) {
      shopifyOrderPayload.phone = identity.orderPhone;
    }

    if (parsedCustomerId) {
      shopifyOrderPayload.customer = { id: parsedCustomerId };
    }

    // Add transactions
    if (isCod) {
      shopifyOrderPayload.transactions = [{
        kind: 'sale',
        status: 'success',
        amount: codUpfrontPaid.toFixed(2),
        currency: order.currency || 'INR',
        gateway: 'razorpay',
        authorization: order.razorpayPaymentId || `cod_upfront_${Date.now()}`,
      }];
    } else if (isZeroPaidOrder) {
      // ₹0 paid (100% store credit / coupon): NO transaction. Shopify refuses a ₹0 sale with 422 "Amount must be
      // greater than zero for sale transactions", which kept these orders out of Shopify (#ZB81594). The order is
      // still created as paid through financial_status, and the store credit / coupon is on its discount lines.
    } else if (orderTotal > 0 && (order.paymentStatus === 'paid' || (order.paymentMethod !== 'COD' && order.paymentMethod !== 'cod'))) {
      shopifyOrderPayload.transactions = [{
        kind: 'sale',
        status: 'success',
        amount: orderTotal.toFixed(2),
        currency: order.currency || 'INR',
        gateway: 'razorpay',
        authorization: order.razorpayPaymentId || `razorpay_${Date.now()}`,
      }];
    }

    // Always attach the discounts (coupon AND store credit) so Shopify's total matches what the customer paid.
    // Store credit used to be left out, so Shopify showed the full price and the sync then copied it back.
    {
      const lineSum = shopifyLineItems.reduce(
        (sum: number, li: any) => sum + Number(li.price || 0) * Number(li.quantity || 1),
        0
      );
      const discountLines = shopifyDiscountCodes({
        discountCode: order.discountCode,
        discountAmount: Number(order.discountAmount || 0),
        storeCreditAmount: Number((order as any).storeCreditAmount || 0),
        lineTotal: lineSum,
        zeroTotal: isZeroPaidOrder && orderTotal <= 0.009,
      });
      if (discountLines.length > 0) shopifyOrderPayload.discount_codes = discountLines;
    }

    // The customer has already paid, so Shopify must receive the order even when its stock
    // count says the variant is sold out. The first attempt respects the stock policy; if
    // Shopify refuses it with "Unable to reserve inventory", send it again ignoring the policy
    // (stock goes negative, as for exchange replacements) and flag the order as oversold.
    let inventoryOverridden = false;
    const sendOrder = async (payload: any, idempotencyKey: string) => {
      try {
        return await createOrder(payload, { idempotencyKey });
      } catch (err: any) {
        if (!isInventoryReservationError(err)) throw err;
        const already = await findShopifyOrderForDedupe(universalOrderNumber);
        if (already?.id) return already;
        console.warn(`[ShopifyOrderSync] ${order.id}: Shopify refused to reserve stock (${String(err?.message || '').slice(0, 160)}); creating the paid order ignoring the stock policy`);
        inventoryOverridden = true;
        return await createOrder(
          {
            ...payload,
            inventory_behaviour: 'decrement_ignoring_policy',
            note_attributes: [
              ...(payload.note_attributes || []),
              { name: 'inventory_override', value: 'insufficient_stock_when_synced' },
            ],
          },
          { idempotencyKey: `${idempotencyKey}-ignoreinv` }
        );
      }
    };

    let createdOrder: any;
    try {
      createdOrder = await sendOrder(shopifyOrderPayload, universalOrderNumber);
    } catch (createErr: any) {
      if (!isContactConflictError(createErr)) throw createErr;
      // Last resort for a contact-field clash Shopify still reports: make sure the
      // first attempt created nothing, then send the order without the top-level
      // contact identity (shipping address keeps name/phone for delivery).
      const already = await findShopifyOrderForDedupe(universalOrderNumber);
      if (already?.id) {
        createdOrder = already;
      } else {
        console.warn(`[ShopifyOrderSync] ${order.id}: contact conflict (${String(createErr?.message || '').slice(0, 160)}); retrying without customer/email/phone`);
        const stripped = { ...shopifyOrderPayload };
        delete stripped.customer;
        delete stripped.email;
        delete stripped.phone;
        stripped.note_attributes = [
          ...(stripped.note_attributes || []),
          ...(emailToUse ? [{ name: 'checkout_email', value: emailToUse }] : []),
          { name: 'sync_fallback', value: 'contact_fields_stripped_after_422' },
        ];
        createdOrder = await sendOrder(stripped, `${universalOrderNumber}-nocontact`);
      }
    }
    const shopifyOrderId = String(createdOrder.id);
    const shopifyOrderName = createdOrder.name || null;

    // Update local Order to synced
    await prisma.order.update({
      where: { id: order.id },
      data: {
        shopifyOrderId,
        shopifyOrderName,
        shopifySyncStatus: 'synced',
        shopifySyncError: null,
        tags: Array.from(new Set(
          [...String(withInventoryTag(order.tags, INV_DEDUCTED_TAG) || '').split(','), ...(inventoryOverridden ? ['oversold'] : [])]
            .map((t) => t.trim())
            .filter(Boolean)
        )).join(', '),
      },
    });

    if (inventoryOverridden) {
      void import('@/lib/services/zohoMailService')
        .then(({ notifyAdminTeam }) =>
          notifyAdminTeam(
            `⚠️ Oversold: ${universalOrderNumber} was paid for stock Shopify shows as unavailable`,
            `<div style="font-family:sans-serif;padding:20px;"><p>Order <b>${universalOrderNumber}</b> is paid and has been created in Shopify (${shopifyOrderName || shopifyOrderId}), but Shopify reported insufficient stock for at least one item, so inventory went negative. Check the stock for its items and either fulfil, restock or contact the customer. The order is tagged <b>oversold</b>.</p></div>`
          )
        )
        .catch((e: any) => console.warn('[ShopifyOrderSync] oversold alert failed:', e?.message));
    }

    // Update WebStoreOrder notes if applicable
    await prisma.webStoreOrder.updateMany({
      where: {
        OR: [
          { orderNumber: universalOrderNumber },
          ...(order.razorpayOrderId ? [{ razorpayOrderId: order.razorpayOrderId }] : []),
        ],
      },
      data: {
        notes: `Shopify: ${shopifyOrderName || shopifyOrderId} | Local: ${order.id}`,
      },
    });

    console.log(`[ShopifyOrderSync] Successfully synced order ${order.id} (${universalOrderNumber}) -> Shopify ${shopifyOrderName || shopifyOrderId}`);

    return {
      success: true,
      shopifyOrderId,
      shopifyOrderName: shopifyOrderName || undefined,
    };
  } catch (err: any) {
    console.error(`[ShopifyOrderSync] Failed to sync order ${orderId} to Shopify:`, err.message);

    // FIX 4: Self-heal check on error in case the order actually got created in Shopify before network timeout
    try {
      const order = await prisma.order.findUnique({
        where: { id: orderId },
        select: { internalOrderNumber: true },
      });
      const orderNum = order?.internalOrderNumber;
      if (orderNum) {
        // After a timeout / 5xx Shopify may still be finishing the create: look a few times before giving up.
        const ambiguous = (err as any)?.ambiguous === true || classifyShopifySyncError(err).kind === 'timeout';
        let found: any = await findShopifyOrderForDedupe(orderNum);
        for (let i = 0; ambiguous && !found?.id && i < 3; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          found = await findShopifyOrderForDedupe(orderNum);
        }
        if (found && found.id) {
          const recoveredId = String(found.id);
          const recoveredName = found.name || null;
          await prisma.order.update({
            where: { id: orderId },
            data: {
              shopifyOrderId: recoveredId,
              shopifyOrderName: recoveredName,
              shopifySyncStatus: 'synced',
              shopifySyncError: null,
            },
          });
          console.log(`[ShopifyOrderSync] Self-healed after catch error: linked Shopify order ${recoveredName || recoveredId}`);
          return {
            success: true,
            shopifyOrderId: recoveredId,
            shopifyOrderName: recoveredName || undefined,
          };
        }
      }
    } catch (healErr: any) {
      console.warn(`[ShopifyOrderSync] Post-error self-heal check failed:`, healErr.message);
    }

    const classified = classifyShopifySyncError(err);
    await prisma.order.update({
      where: { id: orderId },
      data: {
        shopifySyncStatus: 'failed',
        shopifySyncError: `[${classified.kind}${classified.retryable ? ', retrying' : ', needs attention'}] ${classified.message}`.slice(0, 500),
      },
    }).catch(() => {});

    return {
      success: false,
      error: err.message,
    };
  } finally {
    // Guarantees an order is NEVER stranded in 'syncing' status
    try {
      const check = await prisma.order.findUnique({
        where: { id: orderId },
        select: { shopifySyncStatus: true, shopifyOrderId: true },
      });
      if (check && check.shopifySyncStatus === 'syncing') {
        await prisma.order.update({
          where: { id: orderId },
          data: {
            shopifySyncStatus: check.shopifyOrderId ? 'synced' : 'failed',
            shopifySyncError: check.shopifyOrderId ? null : 'Sync exited unexpectedly while syncing',
          },
        });
      }
    } catch (_) {}
  }
}

/**
 * Pulls the latest order details and fulfillments/tracking from Shopify Admin API
 * and synchronizes them to:
 * 1. Master Order (fulfillmentStatus, deliveryStatus, delhivery_awb, tracking_status, deliveredAt)
 * 2. Shipment table (upserts shipments with trackingNumber, courier, trackingUrl, status)
 * 3. WebStoreOrder (fulfillmentStatus, deliveryStatus, trackingNumber, trackingUrl, deliveredAt, shopifyOrderId, shopifyOrderName)
 */
export async function pullAndSyncShopifyOrder(
  shopifyOrderIdOrRecord: string | any,
  options?: {
    localOrderId?: string;
    webStoreOrderId?: string;
    fallbackOrderNumber?: string;
  }
): Promise<PullSyncResult> {
  try {
    let o: any = null;

    if (typeof shopifyOrderIdOrRecord === 'string') {
      const idStr = shopifyOrderIdOrRecord.trim();
      if (/^\d+$/.test(idStr)) {
        o = await fetchOrder(idStr);
      } else if (idStr.startsWith('#') || idStr.toUpperCase().startsWith('ZB')) {
        const found = await findShopifyOrderByInternalNumber(idStr);
        if (found?.id) {
          o = await fetchOrder(String(found.id));
        }
      }
      if (!o && options?.fallbackOrderNumber) {
        const found = await findShopifyOrderByInternalNumber(options.fallbackOrderNumber);
        if (found?.id) {
          o = await fetchOrder(String(found.id));
        }
      }
    } else if (shopifyOrderIdOrRecord && typeof shopifyOrderIdOrRecord === 'object') {
      o = shopifyOrderIdOrRecord;
    }

    if (!o || !o.id) {
      return { success: false, error: 'Shopify order not found or invalid' };
    }

    const shopifyOrderId = String(o.id);
    const shopifyOrderName = o.name || null;

    // Extract universal internal order number
    let extractedNumber = options?.fallbackOrderNumber || '';
    if (!extractedNumber) {
      const tagMatch = (o.tags || '').match(/zb-order-(ZB(?:PF|PP|CX|XX)?\d+|ZB-\d{4}-\d{5})/i);
      if (tagMatch) extractedNumber = tagMatch[1];
    }
    if (!extractedNumber && o.note_attributes) {
      const attr = o.note_attributes.find((na: any) => na.name === 'internal_order_number');
      if (attr && typeof attr.value === 'string' && attr.value.startsWith('ZB')) {
        extractedNumber = attr.value;
      }
    }

    // Determine delivery & fulfillment status
    let fulfillmentStatus = o.fulfillment_status || 'unfulfilled';
    let deliveryStatus = 'pending';
    const lowerTags = (o.tags || '').toLowerCase();

    if (fulfillmentStatus === 'fulfilled') {
      deliveryStatus = 'shipped';
    }
    if (lowerTags.includes('delivered') || lowerTags.includes('shipped_successfully')) {
      deliveryStatus = 'delivered';
    }

    if (o.fulfillments && Array.isArray(o.fulfillments)) {
      for (const f of o.fulfillments) {
        const fStatus = (f.shipment_status || '').toLowerCase();
        if (fStatus === 'delivered' || fStatus === 'success') {
          deliveryStatus = 'delivered';
          break;
        } else if (fStatus === 'out_for_delivery') {
          deliveryStatus = 'out_for_delivery';
          break;
        }
      }
    }

    // 1. Locate master Order
    let order: any = null;
    if (options?.localOrderId) {
      order = await prisma.order.findUnique({
        where: { id: options.localOrderId },
        include: { shipments: true },
      }).catch(() => null);
    }
    if (!order) {
      order = await prisma.order.findUnique({
        where: { shopifyOrderId },
        include: { shipments: true },
      }).catch(() => null);
    }
    if (!order && extractedNumber) {
      order = await prisma.order.findUnique({
        where: { internalOrderNumber: extractedNumber },
        include: { shipments: true },
      }).catch(() => null);
    }

    // Set when a cancellation made in Shopify is accepted here: the order is then cancelled in full (status, time,
    // source, refund), the same as the orders/cancelled webhook, not only its delivery / fulfillment fields.
    let honoredShopifyCancel = false;
    if (o.cancelled_at) {
      const { shouldHonorShopifyOrderCancel } = await import('@/lib/services/orderLifecycleService');
      const decision = shouldHonorShopifyOrderCancel(order, {
        financial_status: o.financial_status,
        cancelled_at: o.cancelled_at,
        cancel_reason: o.cancel_reason,
      });
      if (decision.honor) {
        fulfillmentStatus = 'cancelled';
        deliveryStatus = 'cancelled';
        // Full cancellation (status, source, refund) only for orders placed after go-live; an older order that was
        // cancelled in Shopify keeps its previous handling, so syncing it can never cancel or refund it now.
        const goLive = await (await import('@/lib/go-live')).getGoLive();
        honoredShopifyCancel = Boolean(order?.createdAt && new Date(order.createdAt) >= goLive);
      } else {
        console.warn(
          `[ShopifyOrderSync] Ignoring Shopify cancel for paid local order ` +
            `${order?.internalOrderNumber || order?.id} (reason=${decision.reason})`
        );
        deliveryStatus =
          order?.deliveryStatus && !String(order.deliveryStatus).toLowerCase().includes('cancel')
            ? order.deliveryStatus
            : 'pending';
        fulfillmentStatus =
          order?.fulfillmentStatus && !String(order.fulfillmentStatus).toLowerCase().includes('cancel')
            ? order.fulfillmentStatus
            : 'unfulfilled';
      }
    }

    // Extract primary tracking details
    let primaryTrackingNumber: string | null = null;
    let primaryCourier: string | null = null;
    let primaryTrackingUrl: string | null = null;

    if (Array.isArray(o.fulfillments) && o.fulfillments.length > 0) {
      for (const f of o.fulfillments) {
        const tn = f.tracking_number || (Array.isArray(f.tracking_numbers) ? f.tracking_numbers[0] : null);
        if (tn) {
          primaryTrackingNumber = String(tn);
          primaryCourier = f.tracking_company || f.courier || 'Standard Express';
          primaryTrackingUrl = f.tracking_url || (Array.isArray(f.tracking_urls) ? f.tracking_urls[0] : null)
            || `https://zicabella.shiprocket.co/tracking/${tn}`;
          break;
        }
      }
    }

    // 2. Locate WebStoreOrder
    let webStoreOrder: any = null;
    if (options?.webStoreOrderId) {
      webStoreOrder = await prisma.webStoreOrder.findUnique({
        where: { id: options.webStoreOrderId }
      }).catch(() => null);
    }
    if (!webStoreOrder && extractedNumber) {
      webStoreOrder = await prisma.webStoreOrder.findUnique({
        where: { orderNumber: extractedNumber }
      }).catch(() => null);
    }
    if (!webStoreOrder && order?.internalOrderNumber) {
      webStoreOrder = await prisma.webStoreOrder.findUnique({
        where: { orderNumber: order.internalOrderNumber }
      }).catch(() => null);
    }
    if (!webStoreOrder) {
      webStoreOrder = await prisma.webStoreOrder.findFirst({
        where: {
          OR: [
            { shopifyOrderId },
            { razorpayOrderId: shopifyOrderId },
            { notes: { contains: `Shopify: ${shopifyOrderId}` } },
            ...(order?.id ? [{ notes: { contains: `Local: ${order.id}` } }] : [])
          ]
        }
      }).catch(() => null);
    }

    // 3. Upsert Shipments if master Order exists
    if (order && Array.isArray(o.fulfillments)) {
      for (const f of o.fulfillments) {
        const tn = f.tracking_number || (Array.isArray(f.tracking_numbers) ? f.tracking_numbers[0] : null);
        if (tn) {
          const courier = f.tracking_company || f.courier || 'Standard Express';
          const trackingUrl = f.tracking_url || (Array.isArray(f.tracking_urls) ? f.tracking_urls[0] : null)
            || `https://zicabella.shiprocket.co/tracking/${tn}`;
          const fStatus = (f.shipment_status || '').toLowerCase() === 'delivered' ? 'delivered' : deliveryStatus;

          await prisma.shipment.upsert({
            where: { awb: String(tn) },
            create: {
              orderId: order.id,
              awb: String(tn),
              trackingNumber: String(tn),
              courier,
              status: fStatus,
              trackingUrl,
              type: 'outbound',
            },
            update: {
              courier,
              status: fStatus,
              trackingUrl,
            }
          }).catch((e: any) => console.error('[ShopifyOrderSync] Shipment upsert error:', e.message));
        }
      }
    }

    // 4. Update master Order
    if (order) {
      const discountAmount = webStoreOrder?.discountAmount
        ? Number(webStoreOrder.discountAmount)
        : (order.discountAmount || 0);
      const discountCode = webStoreOrder?.discountCode
        ? webStoreOrder.discountCode
        : (order.discountCode || null);

      let finalTotalPrice = parseFloat(o.total_price || '0');
      const finalSubtotalPrice = o.total_line_items_price
        ? parseFloat(o.total_line_items_price)
        : (o.subtotal_price ? parseFloat(o.subtotal_price) : finalTotalPrice);

      if (discountAmount > 0 && Math.abs(finalTotalPrice - finalSubtotalPrice) < 0.01) {
        finalTotalPrice = finalSubtotalPrice - discountAmount;
      }
      finalTotalPrice = totalAfterStoreCredit({
        shopifyTotal: finalTotalPrice,
        subtotal: finalSubtotalPrice,
        discountAmount: Number(discountAmount) || 0,
        storeCredit: Number((order as any).storeCreditAmount || 0),
      });

      order = await prisma.order.update({
        where: { id: order.id },
        data: {
          shopifyOrderId,
          shopifyOrderName: shopifyOrderName || order.shopifyOrderName,
          shopifySyncStatus: 'synced',
          shopifySyncError: null,
          fulfillmentStatus,
          deliveryStatus,
          ...(honoredShopifyCancel && String(order.status || '').toLowerCase() !== 'cancelled'
            ? { status: 'cancelled', cancelledAt: order.cancelledAt || new Date(), cancelledBy: order.cancelledBy || 'shopify' }
            : {}),
          delhivery_awb: primaryTrackingNumber || order.delhivery_awb,
          tracking_status: deliveryStatus,
          ...(deliveryStatus === 'delivered' ? { deliveredAt: order.deliveredAt || new Date() } : {}),
          totalPrice: finalTotalPrice,
          subtotalPrice: finalSubtotalPrice,
          discountAmount,
          discountCode,
          ...(o.tags ? { tags: o.tags } : {}),
        },
        include: { shipments: true }
      });
    }

    if (honoredShopifyCancel && order?.id) {
      try {
        const { processOrderRefund } = await import('@/lib/services/refundService');
        await processOrderRefund(order.id, 'shopify-cancel');
      } catch (refundErr: any) {
        console.warn(`[ShopifyOrderSync] Refund after Shopify cancel failed for ${order.id}:`, refundErr?.message);
      }
    }

    // 5. Update WebStoreOrder
    if (webStoreOrder) {
      const wsData: any = {
        shopifyOrderId,
        shopifyOrderName: shopifyOrderName || webStoreOrder.shopifyOrderName,
        fulfillmentStatus,
        deliveryStatus,
      };

      if (primaryTrackingNumber) wsData.trackingNumber = primaryTrackingNumber;
      if (primaryTrackingUrl) wsData.trackingUrl = primaryTrackingUrl;
      if (deliveryStatus === 'delivered') wsData.deliveredAt = webStoreOrder.deliveredAt || new Date();

      if (webStoreOrder.notes && !webStoreOrder.notes.includes(shopifyOrderId)) {
        wsData.notes = `${webStoreOrder.notes} | Shopify: ${shopifyOrderId}`;
      } else if (!webStoreOrder.notes) {
        wsData.notes = `Shopify: ${shopifyOrderId}${order ? ` | Local: ${order.id}` : ''}`;
      }

      webStoreOrder = await prisma.webStoreOrder.update({
        where: { id: webStoreOrder.id },
        data: wsData,
      });
    }

    return {
      success: true,
      order,
      webStoreOrder,
      trackingNumber: primaryTrackingNumber || order?.delhivery_awb || webStoreOrder?.trackingNumber || null,
      trackingUrl: primaryTrackingUrl || webStoreOrder?.trackingUrl || null,
      courier: primaryCourier || 'Standard Express',
      deliveryStatus,
      fulfillmentStatus,
    };
  } catch (err: any) {
    console.error('[ShopifyOrderSync] pullAndSyncShopifyOrder error:', err);
    return { success: false, error: err.message };
  }
}

