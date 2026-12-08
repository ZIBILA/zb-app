import { totalAfterStoreCredit } from '@/lib/order-totals';
import prisma from '@/lib/db';
import { extractSizeFromVariant } from '@/lib/utils';
import { shouldHonorShopifyOrderCancel } from '@/lib/services/orderLifecycleService';

/**
 * Imports / updates one Shopify order in the local database. Called by the Shopify webhook route
 * (orders/*) and by the order poller (lib/services/shopifyOrderImport.ts) that catches orders whose
 * webhook never arrived (e.g. orders typed into Shopify admin while the subscription was missing).
 */
export async function handleShopifyOrderWebhook(
  shop: string,
  orderData: any,
  topic?: string,
  /** silent: record the order only. No customer messages, no refunds (used to backfill old orders). */
  opts: { silent?: boolean } = {}
) {
  let shopRecord = await prisma.shop.findUnique({ where: { domain: shop } });
  if (!shopRecord) {
     shopRecord = await prisma.shop.create({ data: { domain: shop, accessToken: 'dummy_for_webhook' }});
  }

  const customerId = orderData.customer?.id?.toString() || 'anonymous';
  let dbCustomer;
  
  if (orderData.customer) {
    dbCustomer = await prisma.customer.upsert({
      where: { shopifyId: customerId },
      create: {
        shopId: shopRecord.id,
        shopifyId: customerId,
        email: orderData.customer.email,
        name: `${orderData.customer.first_name || ''} ${orderData.customer.last_name || ''}`.trim(),
        phone: orderData.customer.phone
      },
      update: {
        email: orderData.customer.email,
        name: `${orderData.customer.first_name || ''} ${orderData.customer.last_name || ''}`.trim(),
        phone: orderData.customer.phone
      }
    });
  } else {
    dbCustomer = await prisma.customer.upsert({
      where: { shopifyId: 'anonymous' },
      create: { shopId: shopRecord.id, shopifyId: 'anonymous', name: 'Anonymous Customer' },
      update: {}
    });
  }

  const orderDate = orderData.created_at ? new Date(orderData.created_at) : new Date();

  // Determine delivery status from fulfillments and tags
  let deliveryStatus = 'pending';
  const lowerTags = (orderData.tags || '').toLowerCase();
  
  if (orderData.fulfillment_status === 'fulfilled') {
    deliveryStatus = 'shipped';
  }

  if (lowerTags.includes('delivered') || lowerTags.includes('shipped_successfully')) {
    deliveryStatus = 'delivered';
  }
  
  if (orderData.fulfillments && Array.isArray(orderData.fulfillments)) {
    for (const f of orderData.fulfillments) {
      const fStatus = (f.shipment_status || '').toLowerCase();
      if (fStatus === 'delivered' || fStatus === 'shipped' || fStatus === 'success') {
        deliveryStatus = 'delivered';
        break;
      } else if (fStatus === 'out_for_delivery') {
        deliveryStatus = 'out_for_delivery';
        break;
      }
    }
  }

  const isMobileAppOrder = lowerTags.includes('apporder') || lowerTags.includes('mobileapp');
  // NOTE: Order.status is intentionally coarse-grained: 'active', 'approved', or 'cancelled'.
  // It does NOT reflect delivery lifecycle states like 'shipped' or 'delivered'.
  // For shipment/delivery state, use Order.deliveryStatus and Order.fulfillmentStatus — those
  // are the fields of record, set by both this webhook handler and manual admin actions.
  let finalStatus = isMobileAppOrder ? 'approved' : 'active';
  let honorShopifyCancel = false;
  let shopifyCancelProtectReason: string | null = null;

  // Attempt to link order by internalOrderNumber if shopifyOrderId doesn't match
  let existingLocalOrder = await prisma.order.findUnique({
    where: { shopifyOrderId: orderData.id.toString() }
  });

  let extractedNumber = '';
  if (!existingLocalOrder) {
    // 1. Try tags matching
    const tagMatch = (orderData.tags || '').match(/zb-order-(ZB(?:PF|PP|CX|XX)?\d+|ZB-\d{4}-\d{5})/i);
    if (tagMatch) {
      extractedNumber = tagMatch[1];
    }

    // 2. Try note attributes matching
    if (!extractedNumber && orderData.note_attributes) {
      const attr = orderData.note_attributes.find((na: any) => na.name === 'internal_order_number');
      if (attr && typeof attr.value === 'string' && attr.value.startsWith('ZB')) {
        extractedNumber = attr.value;
      }
    }

    if (extractedNumber) {
      console.log(`[Webhook] Extracted internal order number: ${extractedNumber}. Searching local database...`);
      const matchedOrder = await prisma.order.findUnique({
        where: { internalOrderNumber: extractedNumber }
      });
      if (matchedOrder) {
        console.log(`[Webhook] Found matching local order ${matchedOrder.id}. Updating shopifyOrderId to ${orderData.id}...`);
        existingLocalOrder = await prisma.order.update({
          where: { id: matchedOrder.id },
          data: {
            shopifyOrderId: orderData.id.toString(),
            shopifyOrderName: orderData.name || null,
            shopifySyncStatus: 'synced',
            shopifySyncError: null
          }
        });

        // Also update corresponding WebStoreOrder or MobileOrder if needed
        if (matchedOrder.orderType === 'WEB_STORE') {
          await prisma.webStoreOrder.updateMany({
            where: { orderNumber: extractedNumber },
            data: {
              notes: `Linked to Shopify: ${orderData.id.toString()} | Local: ${matchedOrder.id}`,
              shopifyOrderId: orderData.id.toString(),
              shopifyOrderName: orderData.name || null,
            }
          }).catch((e: any) => {
            console.error('[Webhook] Failed to update webStoreOrder notes and link:', e.message);
          });
        } else if (matchedOrder.orderType === 'MOBILE_APP') {
          await prisma.mobileOrder.updateMany({
            where: { orderNumber: extractedNumber },
            data: {
              shopifyOrderId: orderData.id.toString(),
              status: 'synced'
            }
          }).catch((e: any) => {
            console.error('[Webhook] Failed to update mobileOrder status:', e.message);
          });
        }
      }
    }
  }

  // Decide cancel AFTER local order is linked — paid ₹0 / coupon orders must not
  // flip to CANCELLED when Shopify auto-cancels an unpaid mirror (ZB81322 class).
  if (topic === 'orders/cancelled' || orderData.cancelled_at) {
    const decision = shouldHonorShopifyOrderCancel(existingLocalOrder, {
      financial_status: orderData.financial_status,
      cancelled_at: orderData.cancelled_at,
      cancel_reason: orderData.cancel_reason,
    });
    honorShopifyCancel = decision.honor;
    shopifyCancelProtectReason = decision.reason;
    if (honorShopifyCancel) {
      finalStatus = 'cancelled';
      deliveryStatus = 'cancelled';
      orderData.fulfillment_status = 'cancelled';
    } else {
      console.warn(
        `[Webhook] Ignoring Shopify cancel for paid local order ` +
          `${existingLocalOrder?.internalOrderNumber || existingLocalOrder?.id} ` +
          `(reason=${decision.reason}, shopify_financial=${orderData.financial_status})`
      );
      finalStatus = existingLocalOrder?.status || finalStatus;
      deliveryStatus =
        existingLocalOrder?.deliveryStatus &&
        !String(existingLocalOrder.deliveryStatus).toLowerCase().includes('cancel')
          ? existingLocalOrder.deliveryStatus
          : 'pending';
      // Do not force fulfillment_status=cancelled onto the local paid order.
      if (
        orderData.fulfillment_status &&
        String(orderData.fulfillment_status).toLowerCase().includes('cancel')
      ) {
        orderData.fulfillment_status =
          existingLocalOrder?.fulfillmentStatus || 'unfulfilled';
      }
    }
  }

  // Resolve WebStoreOrder to get discount details
  let webStoreOrder = null;
  const lookupNumber = extractedNumber || existingLocalOrder?.internalOrderNumber;
  if (lookupNumber) {
    webStoreOrder = await prisma.webStoreOrder.findUnique({
      where: { orderNumber: lookupNumber }
    });
  }
  if (!webStoreOrder) {
    webStoreOrder = await prisma.webStoreOrder.findFirst({
      where: {
        OR: [
          { shopifyOrderId: orderData.id.toString() },
          { razorpayOrderId: orderData.id.toString() },
          { notes: { contains: `Shopify: ${orderData.id}` } }
        ]
      }
    });
  }

  const discountAmount = webStoreOrder?.discountAmount 
    ? Number(webStoreOrder.discountAmount) 
    : (existingLocalOrder?.discountAmount || 0);
  const discountCode = webStoreOrder?.discountCode 
    ? webStoreOrder.discountCode 
    : (existingLocalOrder?.discountCode || null);

  let finalTotalPrice = parseFloat(orderData.total_price || '0');
  const finalSubtotalPrice = orderData.total_line_items_price 
    ? parseFloat(orderData.total_line_items_price) 
    : (orderData.subtotal_price ? parseFloat(orderData.subtotal_price) : finalTotalPrice);

  // Auto-correct undiscounted totalPrice synced from Shopify
  if (discountAmount > 0 && Math.abs(finalTotalPrice - finalSubtotalPrice) < 0.01) {
    finalTotalPrice = finalSubtotalPrice - discountAmount;
  }
  // Store credit paid from the wallet: keep it off the total even when Shopify was never told about it.
  finalTotalPrice = totalAfterStoreCredit({
    shopifyTotal: finalTotalPrice,
    subtotal: finalSubtotalPrice,
    discountAmount: Number(discountAmount) || 0,
    storeCredit: Number((existingLocalOrder as any)?.storeCreditAmount || 0),
  });

  const shopifyPaymentStatus = orderData.financial_status || 'pending';
  const localPaidLike = ['paid', 'cod_upfront_paid', 'partially_paid', 'partially-paid'].includes(
    String(existingLocalOrder?.paymentStatus || '').toLowerCase()
  );
  const shopifyUnpaidLike = ['pending', 'authorized', 'voided', 'expired', ''].includes(
    String(shopifyPaymentStatus || '').toLowerCase()
  );
  // Never downgrade a locally paid order to Shopify pending/voided (₹0 coupon mirrors).
  const resolvedPaymentStatus =
    localPaidLike && shopifyUnpaidLike
      ? existingLocalOrder!.paymentStatus
      : shopifyPaymentStatus;

  const protectedFromShopifyCancel =
    Boolean(topic === 'orders/cancelled' || orderData.cancelled_at) && !honorShopifyCancel;

  // Orders whose parcel we book ourselves (Shiprocket AWB on a local shipment) get their delivery state from the
  // carrier; Shopify's fulfillment/delivery for them is only the copy we push (lib/services/shopifyLifecycleSync.ts).
  // Copying it back would reset "in transit" to "pending", or call a parcel "shipped" before pickup.
  const carrierManaged = existingLocalOrder?.id
    ? (await prisma.shipment.count({ where: { orderId: existingLocalOrder.id, awb: { not: null } } })) > 0
    : false;
  const nextDeliveryStatus = carrierManaged ? existingLocalOrder!.deliveryStatus : deliveryStatus;
  const nextFulfillmentStatus = carrierManaged
    ? existingLocalOrder!.fulfillmentStatus
    : orderData.fulfillment_status || 'unfulfilled';

  const order = await prisma.order.upsert({
    where: { shopifyOrderId: orderData.id.toString() },
    create: {
      shopId: shopRecord.id,
      shopifyOrderId: orderData.id.toString(),
      shopifyOrderName: orderData.name || null,
      internalOrderNumber: extractedNumber || null,
      shopifySyncStatus: 'synced',
      customerId: dbCustomer.id,
      status: finalStatus,
      totalPrice: finalTotalPrice,
      subtotalPrice: finalSubtotalPrice,
      totalTax: parseFloat(orderData.total_tax || '0'),
      currency: orderData.currency || 'INR',
      paymentStatus: shopifyPaymentStatus,
      paymentMethod: orderData.gateway || (orderData.payment_gateway_names && orderData.payment_gateway_names[0]) || null,
      fulfillmentStatus: orderData.fulfillment_status || 'unfulfilled',
      deliveryStatus: deliveryStatus,
      deliveredAt: deliveryStatus === 'delivered' ? new Date() : null,
      shippingAddress: orderData.shipping_address ? JSON.stringify(orderData.shipping_address) : null,
      billingAddress: orderData.billing_address ? JSON.stringify(orderData.billing_address) : null,
      note: orderData.note || null,
      tags: orderData.tags || null,
      discountAmount: discountAmount,
      discountCode: discountCode,
      ...(honorShopifyCancel
        ? { cancelledAt: orderData.cancelled_at ? new Date(orderData.cancelled_at) : new Date(), cancelledBy: 'shopify' }
        : {}),
      createdAt: orderDate
    },
    update: {
      status: finalStatus,
      shopifyOrderName: orderData.name || null,
      totalPrice: finalTotalPrice,
      subtotalPrice: finalSubtotalPrice,
      totalTax: parseFloat(orderData.total_tax || '0'),
      currency: orderData.currency || 'INR',
      paymentStatus: resolvedPaymentStatus,
      paymentMethod: orderData.gateway || (orderData.payment_gateway_names && orderData.payment_gateway_names[0]) || existingLocalOrder?.paymentMethod || null,
      fulfillmentStatus: nextFulfillmentStatus,
      deliveryStatus: nextDeliveryStatus,
      ...(nextDeliveryStatus === 'delivered' ? { deliveredAt: existingLocalOrder?.deliveredAt || new Date() } : {}),
      shippingAddress: orderData.shipping_address ? JSON.stringify(orderData.shipping_address) : null,
      billingAddress: orderData.billing_address ? JSON.stringify(orderData.billing_address) : null,
      note: orderData.note || null,
      tags: orderData.tags || null,
      discountAmount: discountAmount,
      discountCode: discountCode,
      ...(honorShopifyCancel
        ? {
            cancelledAt: existingLocalOrder?.cancelledAt || (orderData.cancelled_at ? new Date(orderData.cancelled_at) : new Date()),
            cancelledBy: existingLocalOrder?.cancelledBy || 'shopify',
          }
        : {}),
      ...(protectedFromShopifyCancel
        ? {
            shopifySyncStatus: 'needs_review',
            shopifySyncError: `Shopify cancel ignored (${shopifyCancelProtectReason}); local paid order kept active`,
          }
        : {}),
    }
  });

  if (honorShopifyCancel && existingLocalOrder?.id) {
    try {
      const { restoreOrderSkus } = await import('@/lib/services/skuService');
      const { INV_RESTORED_TAG, withInventoryTag } = await import('@/lib/inventoryPolicy');
      await restoreOrderSkus(existingLocalOrder.id, 'CANCEL_RESTORE', 'Shopify (Cancelled)', {
        adjustShopify: false,
      });
      await prisma.order.update({
        where: { id: existingLocalOrder.id },
        data: { tags: withInventoryTag(existingLocalOrder.tags, INV_RESTORED_TAG) },
      });
    } catch (skuErr) {
      console.error('[Webhook] SKU restore on Shopify cancel failed:', skuErr);
    }
  }

  // Sync Fulfillments / Tracking Details to Shipment table in DB
  if (orderData.fulfillments && Array.isArray(orderData.fulfillments) && orderData.fulfillments.length > 0) {
    for (const f of orderData.fulfillments) {
      const trackingNumber = f.tracking_number || f.tracking_numbers?.[0];
      const courier = f.tracking_company || f.courier || 'Standard Express';
      const trackingUrl = f.tracking_url || f.tracking_urls?.[0] || (trackingNumber ? `https://www.shiprocket.in/shipment-tracking/?awb=${trackingNumber}` : null);
      
      if (trackingNumber) {
        await prisma.shipment.upsert({
          where: { awb: trackingNumber },
          create: {
            orderId: order.id,
            awb: trackingNumber,
            trackingNumber: trackingNumber,
            courier: courier,
            status: deliveryStatus,
            trackingUrl: trackingUrl,
          },
          update: {
            courier: courier,
            status: deliveryStatus,
            trackingUrl: trackingUrl,
          }
        }).catch((e: any) => console.error('[Webhook] Failed to upsert shipment:', e.message));

        await prisma.order.update({
          where: { id: order.id },
          data: {
            delhivery_awb: trackingNumber,
            tracking_status: deliveryStatus
          }
        }).catch((e: any) => console.error('[Webhook] Failed to update order AWB:', e.message));
      }
    }
  }

  // Fallback resolve WebStoreOrder if not matched earlier
  if (!webStoreOrder && (order.internalOrderNumber || order.shopifyOrderId)) {
    webStoreOrder = await prisma.webStoreOrder.findFirst({
      where: {
        OR: [
          ...(order.shopifyOrderId ? [{ shopifyOrderId: order.shopifyOrderId }] : []),
          ...(order.internalOrderNumber ? [{ orderNumber: order.internalOrderNumber }] : []),
        ]
      }
    }).catch(() => null);
  }

  // ── Sync fulfillment/tracking/delivery back to the customer-facing WebStoreOrder ──
  if (webStoreOrder) {
    // Derive tracking from fulfillments (first with an AWB), fall back to Order fields
    let wsTrackingNumber: string | null = null;
    let wsTrackingUrl: string | null = null;
    if (Array.isArray(orderData.fulfillments)) {
      for (const f of orderData.fulfillments) {
        const tn = f.tracking_number || f.tracking_numbers?.[0] || null;
        if (tn) {
          wsTrackingNumber = tn;
          wsTrackingUrl = f.tracking_url || f.tracking_urls?.[0]
            || (tn ? `https://www.shiprocket.in/shipment-tracking/?awb=${tn}` : null);
          break;
        }
      }
    }
    if (!wsTrackingNumber && !webStoreOrder.trackingNumber && order.delhivery_awb) {
      wsTrackingNumber = order.delhivery_awb;
    }

    const wsData: any = {
      fulfillmentStatus: orderData.fulfillment_status || webStoreOrder.fulfillmentStatus || 'unfulfilled',
      deliveryStatus: deliveryStatus,
    };
    // Only overwrite tracking fields when we actually have a value — never null out a
    // manually-entered AWB from the admin PATCH.
    if (wsTrackingNumber) wsData.trackingNumber = wsTrackingNumber;
    if (wsTrackingUrl) wsData.trackingUrl = wsTrackingUrl;
    if (deliveryStatus === 'delivered') wsData.deliveredAt = webStoreOrder.deliveredAt || new Date();
    // Ensure the link is persisted even if B1 didn't run this cycle
    if (!webStoreOrder.shopifyOrderId) {
      wsData.shopifyOrderId = orderData.id.toString();
      wsData.shopifyOrderName = orderData.name || null;
    }

    await prisma.webStoreOrder.update({
      where: { id: webStoreOrder.id },
      data: wsData,
    }).catch((e: any) => console.error('[Webhook] Failed to sync tracking to webStoreOrder:', e.message));
  }

  // Only refund when we actually honored a customer-facing cancel (not protected paid ₹0).
  if (finalStatus === 'cancelled' && honorShopifyCancel && !opts.silent) {
    try {
      const { processOrderRefund } = await import('@/lib/services/refundService');
      await processOrderRefund(order.id);
    } catch (refundErr) {
      console.error(`[Webhook Route] Refund failed for order ${order.id}:`, refundErr);
    }
  }

  // Guard line-item sync: only delete local items not in payload when we have
  // an authoritative, full line-item list. Thin/partial payloads on topics like
  // orders/fulfilled or orders/cancelled may omit items and must not trigger deletion.
  if (orderData.line_items && Array.isArray(orderData.line_items) && orderData.line_items.length > 0) {
    const shopifyItemIds = orderData.line_items.map((item: any) => item.id.toString());

    // Only delete items that are no longer in the payload on authoritative topics
    const isAuthoritativeTopic = topic === 'orders/create' || topic === 'orders/updated';
    if (isAuthoritativeTopic) {
      // Safety check: count existing local items and compare with payload
      const existingItemCount = await prisma.orderItem.count({ where: { orderId: order.id } });
      const payloadItemCount = orderData.line_items.length;

      if (existingItemCount > 0 && payloadItemCount < existingItemCount * 0.5) {
        // Payload has significantly fewer items than local — likely a partial/thin payload
        console.warn(
          `[Webhook] SKIPPING item deletion for order ${order.id}: ` +
          `payload has ${payloadItemCount} items but local DB has ${existingItemCount}. ` +
          `This looks like a partial payload that could wipe legitimate items.`
        );
      } else {
        await prisma.orderItem.deleteMany({
          where: {
            orderId: order.id,
            shopifyLineItemId: { notIn: shopifyItemIds }
          }
        });
      }
    }

    for (const item of orderData.line_items) {
      const shopifyProductId = item.product_id?.toString();
      let dbProductId = null;
      let itemImage = null;
      
      if (shopifyProductId) {
        const prod = await prisma.product.findUnique({ where: { shopifyProductId } });
        dbProductId = prod?.id || null;
        itemImage = prod?.featuredImage || null;
      }

      const vTitle = item.variant_title && item.variant_title !== "Default Title" ? item.variant_title : null;
      const vId = item.variant_id ? String(item.variant_id) : null;
      const itemSize = extractSizeFromVariant(item.variant_title, item.sku, item.title);

      await prisma.orderItem.upsert({
        where: { shopifyLineItemId: item.id.toString() },
        create: {
          orderId: order.id,
          shopifyLineItemId: item.id.toString(),
          productId: dbProductId, 
          title: item.title,
          quantity: item.quantity,
          price: parseFloat(item.price || '0'),
          sku: item.sku || null,
          image: itemImage || null,
          variantId: vId,
          variantTitle: vTitle,
          size: itemSize,
        },
        update: {
          quantity: item.quantity,
          price: parseFloat(item.price || '0'),
          sku: item.sku || null,
          image: itemImage || null,
          variantId: vId,
          variantTitle: vTitle,
          size: itemSize,
        }
      });
    }
  }

  // Trigger WhatsApp Notifications
  const phone = orderData.customer?.phone || orderData.billing_address?.phone || orderData.shipping_address?.phone || dbCustomer?.phone;
  if (phone && !opts.silent) {
    try {
      const { getWhatsAppSetting } = await import('@/lib/whatsapp/logger');
      let orderIdStr = orderData.order_number || orderData.id?.toString();
      if (order.internalOrderNumber) {
        orderIdStr = order.internalOrderNumber;
      }

      // Every send below goes through deliverOrderWhatsApp(): it claims `order:<ref>:<EVENT>` first, so repeated
      // or concurrent webhooks (and the lifecycle scanner, which shares the keys) can never message twice.
      const { deliverOrderWhatsApp } = await import('@/lib/notifications/whatsapp-events');
      const { normalizeOrderRef, isFreshParcelEvent } = await import('@/lib/notifications/customer-events');
      const { toggleDefault } = await import('@/lib/whatsapp/automation-defaults');
      // Shopify calls back after OUR lifecycle sync marks an order fulfilled / delivered there (lib/services/
      // shopifyLifecycleSync.ts). That is bookkeeping, not news: shipped / out-for-delivery / delivered messages go out
      // only while the carrier's own latest scan is recent, never for a parcel that moved days ago.
      const localShipment = await prisma.shipment.findFirst({
        where: { orderId: order.id, NOT: { type: { in: ['reverse_pickup', 'reverse', 'return', 'exchange_pickup'] } } },
        orderBy: { createdAt: 'desc' },
        select: { events: true, updatedAt: true },
      });
      const parcelFresh = isFreshParcelEvent(order, localShipment);
      const ref = order.internalOrderNumber || order.id;
      const legacyOrderIds = [String(orderIdStr), order.shopifyOrderName, order.shopifyOrderId];
      const customerName = orderData.customer?.first_name || orderData.billing_address?.first_name || 'there';
      const enabled = async (key: string) => (await getWhatsAppSetting(key, toggleDefault(key))) === 'true';
      const used = async (settingKey: string, ...defaults: string[]) =>
        Array.from(new Set([await getWhatsAppSetting(settingKey, defaults[0]), ...defaults]));

      if (topic === 'orders/create' || (topic === 'orders/paid' && order.paymentStatus === 'paid')) {
        const gateway = (orderData.gateway || (orderData.payment_gateway_names && orderData.payment_gateway_names[0]) || '').toLowerCase();
        const isCOD = gateway.includes('cod') || gateway.includes('cash_on_delivery') || gateway.includes('delivery') || gateway.includes('manual');

        if (isCOD) {
          if (await enabled('cod_confirmation_enabled')) {
            const { sendCODConfirmation } = await import('@/lib/whatsapp/templates');
            await deliverOrderWhatsApp({
              event: 'ORDER_CONFIRMED', orderRef: ref, rawPhone: phone, legacyOrderIds,
              legacyTemplates: await used('template_cod_confirmation', 'zica_cod_confirmation_v1'),
              run: (to) => sendCODConfirmation({ phone: to, customerName, orderId: String(orderIdStr) }),
            });
          }
        } else if (await enabled('order_confirmed')) {
          const firstLineItem = (orderData.line_items || [])[0];
          const productImageUrl = firstLineItem?.image?.src || firstLineItem?.image || '';
          const orderStatusUrl = orderData.order_status_url || '';
          const totalAmount = orderData.total_price || orderData.current_total_price || '';
          const itemCount = (orderData.line_items || []).length || 1;
          const { sendOrderConfirmation } = await import('@/lib/whatsapp/templates');
          const { getStoreCreditEarnedForOrder } = await import('@/lib/storeCreditsHelper');
          const storeCreditAmount = await getStoreCreditEarnedForOrder(order.id).catch(() => 0);
          const prepaidConfirmTemplate = String(await getWhatsAppSetting('template_order_confirmed_prepaid', '') || '').trim();
          await deliverOrderWhatsApp({
            event: 'ORDER_CONFIRMED', orderRef: ref, rawPhone: phone, legacyOrderIds,
            legacyTemplates: [...(await used('template_order_confirmed', 'zica_order_confirmed_v1')), ...(prepaidConfirmTemplate ? [prepaidConfirmTemplate] : [])],
            run: (to) => sendOrderConfirmation({ phone: to, customerName, orderId: String(orderIdStr), productImageUrl, orderStatusUrl, totalAmount, itemCount, storeCreditAmount }),
          });
        }
      } else if (topic === 'orders/fulfilled') {
        if (parcelFresh && (await enabled('order_shipped'))) {
          const fulfillment = orderData.fulfillments?.[0] || {};
          const trackingNumber = fulfillment.tracking_number || '';
          const trackingUrl = fulfillment.tracking_url || fulfillment.tracking_urls?.[0] || '';
          // No tracking yet → send nothing now; the carrier status scan sends it once the AWB exists.
          if (trackingNumber) {
            const { sendShippingUpdate } = await import('@/lib/whatsapp/templates');
            await deliverOrderWhatsApp({
              event: 'ORDER_SHIPPED', orderRef: ref, rawPhone: phone, legacyOrderIds,
              legacyTemplates: await used('template_order_shipped', 'zica_order_shipped', 'zb_order_tracking'),
              run: (to) => sendShippingUpdate({ phone: to, customerName, orderId: String(orderIdStr), trackingNumber, trackingUrl }),
            });
          }
        }
      } else if (topic === 'orders/cancelled' || orderData.cancelled_at) {
        // Cancellation only. The refund message is a separate event, sent once the refund is actually initiated.
        if (await enabled('order_cancelled_enabled')) {
          const { sendOrderCancelled } = await import('@/lib/whatsapp/templates');
          await deliverOrderWhatsApp({
            event: 'ORDER_CANCELLED', orderRef: ref, rawPhone: phone, legacyOrderIds,
            run: (to) => sendOrderCancelled({ phone: to, customerName, orderId: normalizeOrderRef(ref) }),
          });
        }
      } else if (topic === 'orders/updated') {
        let shipmentStatus = '';
        if (orderData.fulfillments && Array.isArray(orderData.fulfillments)) {
          for (const f of orderData.fulfillments) {
            if (f.shipment_status) {
              shipmentStatus = f.shipment_status.toLowerCase();
              break;
            }
          }
        }

        const isDelivered = deliveryStatus === 'delivered' || shipmentStatus === 'delivered' || shipmentStatus === 'success';
        const isOutForDelivery = deliveryStatus === 'out_for_delivery' || shipmentStatus === 'out_for_delivery';

        if (isDelivered) {
          if (parcelFresh && (await enabled('order_delivered'))) {
            const firstLineItem = (orderData.line_items || [])[0];
            const productImageUrl = firstLineItem?.image?.src || firstLineItem?.image || '';
            const totalAmount = orderData.total_price || orderData.current_total_price || '';
            const itemCount = (orderData.line_items || []).length || 1;
            const { sendDelivered } = await import('@/lib/whatsapp/templates');
            await deliverOrderWhatsApp({
              event: 'ORDER_DELIVERED', orderRef: ref, rawPhone: phone, legacyOrderIds,
              legacyTemplates: await used('template_order_delivered', 'zica_order_delivered_v1', 'zb_order_delivered'),
              run: (to) => sendDelivered({ phone: to, customerName, orderId: String(orderIdStr), productImageUrl, totalAmount, itemCount }),
            });
          }
        } else if (isOutForDelivery) {
          if (parcelFresh && (await enabled('out_for_delivery'))) {
            const { sendOutForDelivery } = await import('@/lib/whatsapp/templates');
            await deliverOrderWhatsApp({
              event: 'ORDER_OUT_FOR_DELIVERY', orderRef: ref, rawPhone: phone, legacyOrderIds,
              legacyTemplates: await used('template_out_for_delivery', 'zb_out_for_delivery'),
              run: (to) => sendOutForDelivery({ phone: to, orderId: String(orderIdStr), customerName }),
            });
          }
        } else if (orderData.fulfillment_status === 'partial' && (await enabled('order_status'))) {
          // A refund is never announced from here — refunds notify only from the refund-initiated trigger.
          const { sendOrderStatus } = await import('@/lib/whatsapp/templates');
          await deliverOrderWhatsApp({
            event: 'ORDER_SHIPPED', orderRef: `${ref}:partial`, rawPhone: phone, legacyOrderIds,
            run: (to) => sendOrderStatus({
              phone: to, customerName, orderId: String(orderIdStr), status: 'Partially Shipped',
              extraInfo: 'Part of your order is on its way. The rest will follow soon.',
              orderStatusUrl: orderData.order_status_url || '',
            }),
          });
        }
      }
    } catch (err: any) {
      console.error('[Shopify Webhook WhatsApp] Failed to process WhatsApp notifications:', err.message);
    }
  }
}
