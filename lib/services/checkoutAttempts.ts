/**
 * One saved web order, several Razorpay orders.
 *
 * When a shopper reopens or retries checkout, /api/checkout/razorpay reuses the saved pending order and points it
 * at the new Razorpay order. Money can still arrive on an earlier one (an old payment window, a late UPI approval),
 * which used to match nothing and became an "Unresolved order" placeholder. Each attempt is therefore remembered
 * with what was on the order at that moment, and put back when that attempt is the one that gets paid.
 *
 * Stored as WebhookEvent rows (processed, so no job picks them up) to avoid a schema change.
 */
import prisma from '@/lib/db';

const SOURCE = 'checkout-attempt';
const keyFor = (razorpayOrderId: string) => `${SOURCE}:${razorpayOrderId}`;
const PAID_LIKE = ['paid', 'success', 'captured', 'cod_upfront_paid', 'partially_paid', 'partially-paid', 'refunded', 'partially_refunded'];

const ORDER_FIELDS = [
  'totalPrice', 'subtotalPrice', 'currency', 'displayCountry', 'shippingAddress', 'billingAddress', 'paymentMethod',
  'tags', 'discountCode', 'discountAmount', 'storeCreditAmount', 'note',
] as const;
const ITEM_FIELDS = ['shopifyLineItemId', 'productId', 'title', 'quantity', 'price', 'sku', 'variantId', 'image'] as const;
const MIRROR_FIELDS = [
  'customerName', 'customerEmail', 'customerPhone', 'shippingAddress', 'items', 'subtotal', 'discountCode',
  'discountAmount', 'storeCreditAmount', 'totalAmount', 'paymentMethod',
] as const;

const pick = (row: any, fields: readonly string[]) => Object.fromEntries(fields.map((f) => [f, row[f]]));

/** Call once the pending order is saved and linked. Never blocks checkout. */
export async function recordCheckoutAttempt(orderId: string, razorpayOrderId: string): Promise<void> {
  try {
    const order: any = await prisma.order.findUnique({ where: { id: orderId }, include: { items: true } });
    if (!order) return;
    const mirror: any = await prisma.webStoreOrder.findFirst({ where: { razorpayOrderId } });
    const payload = JSON.stringify({
      razorpayOrderId,
      order: pick(order, ORDER_FIELDS),
      items: order.items.map((i: any) => pick(i, ITEM_FIELDS)),
      mirror: mirror ? pick(mirror, MIRROR_FIELDS) : null,
    });
    await prisma.webhookEvent.upsert({
      where: { eventKey: keyFor(razorpayOrderId) },
      create: { source: SOURCE, eventType: 'attempt', eventKey: keyFor(razorpayOrderId), orderId, payload, processed: true, processedAt: new Date() },
      update: { orderId, payload },
    });
  } catch (err: any) {
    console.warn(`[CheckoutAttempt] Could not record ${razorpayOrderId}:`, err?.message || err);
  }
}

/**
 * A payment arrived for `razorpayOrderId`. If a saved order was moved off it, move it back, with that attempt's
 * items and totals. Does nothing when an order already carries the id, or when the saved order has since been paid
 * through another attempt (a second charge must surface for review, not be merged silently).
 */
export async function restoreCheckoutAttempt(razorpayOrderId: string): Promise<boolean> {
  // Never throws: on any error the caller carries on to its existing recovery path.
  try {
    return await restore(razorpayOrderId);
  } catch (err: any) {
    console.error(`[CheckoutAttempt] Could not restore ${razorpayOrderId}:`, err?.message || err);
    return false;
  }
}

async function restore(razorpayOrderId: string): Promise<boolean> {
  if (await prisma.order.findUnique({ where: { razorpayOrderId }, select: { id: true } })) return false;
  const attempt = await prisma.webhookEvent.findUnique({ where: { eventKey: keyFor(razorpayOrderId) } });
  if (!attempt?.orderId) return false;
  const saved: any = await prisma.order.findUnique({ where: { id: attempt.orderId } });
  if (!saved || saved.razorpayPaymentId || saved.shopifyOrderId) return false;
  if (PAID_LIKE.includes(String(saved.paymentStatus || '').toLowerCase())) return false;

  const snap = JSON.parse(attempt.payload);
  const restored = await prisma.$transaction(async (tx: any) => {
    // Conditional write first: a second webhook running at the same moment changes nothing.
    const { count } = await tx.order.updateMany({
      where: { id: saved.id, razorpayPaymentId: null, razorpayOrderId: saved.razorpayOrderId },
      data: { ...snap.order, razorpayOrderId },
    });
    if (count === 0) return false;
    await tx.orderItem.deleteMany({ where: { orderId: saved.id } });
    await tx.orderItem.createMany({ data: snap.items.map((i: any) => ({ ...i, orderId: saved.id })) });
    if (snap.mirror && saved.internalOrderNumber) {
      await tx.webStoreOrder.updateMany({
        where: { orderNumber: saved.internalOrderNumber },
        data: { ...snap.mirror, razorpayOrderId },
      });
    }
    return true;
  });
  if (restored) console.warn(`[CheckoutAttempt] Payment arrived on an earlier attempt; order ${saved.internalOrderNumber || saved.id} restored to ${razorpayOrderId}`);
  return restored;
}
