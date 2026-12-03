import { NextResponse } from 'next/server';
import crypto from 'crypto';
import prisma from '@/lib/db';
import { refreshStorefront } from '@/lib/storefrontRefresh';
import { handleShopifyOrderWebhook } from '@/lib/services/shopifyOrderWebhook';

export async function POST(req: Request) {
  try {
    const topic = req.headers.get('x-shopify-topic');
    const shop = req.headers.get('x-shopify-shop-domain');
    const hmac = req.headers.get('x-shopify-hmac-sha256');
    const webhookId = req.headers.get('x-shopify-webhook-id');

    if (!topic || !shop || !hmac) {
      return NextResponse.json({ error: 'Missing webhook headers' }, { status: 400 });
    }

    const rawBody = await req.text();
    let verified = false;
    if (process.env.SHOPIFY_API_SECRET) {
      const hash = crypto.createHmac('sha256', process.env.SHOPIFY_API_SECRET).update(rawBody, 'utf8').digest('base64');
      if (hash === hmac) verified = true;
    }
    if (!verified && process.env.SHOPIFY_WEBHOOK_SECRET) {
      const hash = crypto.createHmac('sha256', process.env.SHOPIFY_WEBHOOK_SECRET).update(rawBody, 'utf8').digest('base64');
      if (hash === hmac) verified = true;
    }

    if (!verified) {
      console.warn('Webhook HMAC validation failed (Warning only for dev/testing)');
      // If NOT in development and we have configured secrets, reject the request
      if (process.env.NODE_ENV === 'production') {
        console.error('Webhook signature validation failed in production. Blocking request.');
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
    }

    // Idempotency check: prevent duplicate webhook processing
    if (webhookId) {
      try {
        const existing = await prisma.webhookEvent.findFirst({
          where: {
            source: 'shopify-admin',
            eventType: topic,
            payload: { contains: webhookId },
            processed: true,
          },
        });
        if (existing) {
          return NextResponse.json({ success: true, message: 'Webhook already processed' }, { status: 200 });
        }
      } catch (dbErr) {
        console.warn('[Shopify Admin Webhook] Idempotency lookup error:', dbErr);
      }
    }

    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: 'Malformed JSON payload' }, { status: 400 });
    }

    switch (topic) {
      case 'orders/create':
      case 'orders/paid':
      case 'orders/fulfilled':
      case 'orders/cancelled':
      case 'orders/updated':
        await handleShopifyOrderWebhook(shop, payload, topic);
        break;
      case 'fulfillments/create':
      case 'fulfillments/update':
        await handleFulfillmentWebhook(shop, payload);
        break;
      case 'refunds/create':
        await handleRefundWebhook(shop, payload);
        break;
      case 'inventory_levels/update':
        await handleInventoryWebhook(shop, payload);
        break;
      case 'products/create':
      case 'products/update':
      case 'products/delete':
      case 'collections/create':
      case 'collections/update':
      case 'collections/delete':
        // Catalogue changed in Shopify → drop cached copies and re-render the storefront pages.
        await refreshStorefront();
        break;
      default:
        console.log(`Unhandled webhook topic: ${topic}`);
    }

    // Record webhook event in database for idempotency & audit
    if (webhookId) {
      try {
        await prisma.webhookEvent.create({
          data: {
            source: 'shopify-admin',
            eventType: topic,
            payload: JSON.stringify({ webhookId, shop, topic, receivedAt: new Date().toISOString() }),
            processed: true,
            processedAt: new Date(),
          },
        });
      } catch (dbErr) {
        console.warn('[Shopify Admin Webhook] Failed to log webhook event:', dbErr);
      }
    }

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error: any) {
    console.error(`Error processing webhook:`, error);
    return NextResponse.json({ error: error?.message || 'Internal server error processing webhook' }, { status: 500 });
  }
}

async function handleRefundWebhook(shop: string, refundData: any) {
  // A Shopify refund is money going back to the customer, not a return request. This handler
  // used to upsert a `Return` row per refunded line item, which turned every cancelled order
  // (and every refund typed into Shopify admin) into a phantom "return" in the Returns queue,
  // the customer's My Returns list and the return counters. Genuine returns are created only by
  // the return flow (ReturnRequest / portal), and refund results from Razorpay are applied by
  // the Razorpay webhook. Nothing is written here; rows created by the old behaviour are hidden
  // by lib/returns-filter.ts.
  const orderId = refundData?.order_id?.toString();
  console.log(`[Shopify Webhook] refunds/create for order ${orderId || 'unknown'} acknowledged (no Return row created)`);
}

async function handleInventoryWebhook(shop: string, inventoryData: any) {
  const shopRecord = await prisma.shop.findUnique({ where: { domain: shop } });
  if (!shopRecord) return;

  const inventoryItemId = inventoryData.inventory_item_id?.toString();
  const locationId = inventoryData.location_id?.toString();
  const available = inventoryData.available || 0;

  if (!inventoryItemId || !locationId) return;

  // 1. Try the legacy product-level lookup (matches the first variant stored on Product)
  let product = await prisma.product.findUnique({
    where: { inventoryItemId }
  });

  // 2. If not found, search product_skus for variant-level match
  // This captures webhooks for non-first variants that the product-level lookup misses
  if (!product) {
    try {
      const skuRows: any[] = await prisma.$queryRawUnsafe(
        `SELECT DISTINCT product_id FROM product_skus WHERE inventory_item_id = $1 LIMIT 1`,
        inventoryItemId
      );
      if (skuRows.length > 0) {
        product = await prisma.product.findUnique({
          where: { id: skuRows[0].product_id }
        });
        if (product) {
          console.log(`[Webhook] Matched inventory_item_id ${inventoryItemId} via product_skus → product ${product.id} (${product.title})`);
        }
      }
    } catch (e) {
      console.error(`[Webhook] Error searching product_skus for inventory_item_id ${inventoryItemId}:`, e);
    }
  }

  if (!product) {
    console.warn(`Product not found for inventory item ${inventoryItemId} (checked Product.inventoryItemId and product_skus.inventory_item_id)`);
    return;
  }

  await prisma.inventory.upsert({
    where: {
      productId_locationId: { productId: product.id, locationId }
    },
    create: {
      productId: product.id,
      locationId: locationId,
      stockQuantity: available,
      reservedQuantity: 0
    },
    update: {
      stockQuantity: available
    }
  });

  console.log(`Inventory updated for ${inventoryItemId} at ${locationId} (product: ${product.title})`);
  // Stock changed in Shopify: drop the cached catalogue so the website and app show it now, not after the cache expires.
  refreshStorefront();
}

async function handleFulfillmentWebhook(shop: string, fulfillment: any) {
  if (!fulfillment || !fulfillment.order_id) {
    console.warn('[Fulfillment Webhook] Missing fulfillment or order_id in payload');
    return;
  }

  const shopifyOrderId = fulfillment.order_id.toString();

  // Find linked master Order and WebStoreOrder
  let order = await prisma.order.findUnique({
    where: { shopifyOrderId }
  }).catch((e: any) => {
    console.error('[Fulfillment Webhook] Error fetching Order:', e.message);
    return null;
  });

  let webStoreOrder = await prisma.webStoreOrder.findFirst({
    where: { shopifyOrderId }
  }).catch((e: any) => {
    console.error('[Fulfillment Webhook] Error fetching WebStoreOrder by shopifyOrderId:', e.message);
    return null;
  });

  // Fallback: If WebStoreOrder is not yet linked with shopifyOrderId, resolve via Order's internalOrderNumber
  if (!webStoreOrder && order?.internalOrderNumber) {
    webStoreOrder = await prisma.webStoreOrder.findUnique({
      where: { orderNumber: order.internalOrderNumber }
    }).catch(() => null);
  }

  // Derive tracking & courier info
  const trackingNumber = fulfillment.tracking_number || (Array.isArray(fulfillment.tracking_numbers) ? fulfillment.tracking_numbers[0] : null) || null;
  const courier = fulfillment.tracking_company || fulfillment.courier || 'Standard Express';
  const trackingUrl = fulfillment.tracking_url || (Array.isArray(fulfillment.tracking_urls) ? fulfillment.tracking_urls[0] : null)
    || (trackingNumber ? `https://www.shiprocket.in/shipment-tracking/?awb=${trackingNumber}` : null);

  // Map fulfillment shipment_status to deliveryStatus
  const shipmentStatus = (fulfillment.shipment_status || '').toLowerCase();
  let deliveryStatus = 'shipped';
  if (shipmentStatus === 'delivered' || shipmentStatus === 'success') {
    deliveryStatus = 'delivered';
  } else if (shipmentStatus === 'out_for_delivery') {
    deliveryStatus = 'out_for_delivery';
  } else if (shipmentStatus === 'failure' || shipmentStatus === 'error') {
    deliveryStatus = 'failed';
  } else if (fulfillment.status === 'cancelled') {
    deliveryStatus = 'cancelled';
  }

  const isCancelled = fulfillment.status === 'cancelled';
  const fulfillmentStatus = isCancelled ? 'unfulfilled' : 'fulfilled';

  // Our own Shiprocket shipment is the source of truth for its status; this fulfillment is the copy we pushed.
  if (order && (await prisma.shipment.count({ where: { orderId: order.id, awb: { not: null } } })) > 0) {
    if (!isCancelled && order.fulfillmentStatus !== 'fulfilled') {
      await prisma.order
        .update({ where: { id: order.id }, data: { fulfillmentStatus: 'fulfilled' } })
        .catch((e: any) => console.error('[Fulfillment Webhook] Failed to update order:', e.message));
    }
    return;
  }

  // 1. Upsert Shipment row if trackingNumber is present
  if (trackingNumber && order) {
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
    }).catch((e: any) => console.error('[Fulfillment Webhook] Failed to upsert shipment:', e.message));
  }

  // 2. Update master Order
  if (order) {
    const orderData: any = {
      deliveryStatus: deliveryStatus,
      fulfillmentStatus: fulfillmentStatus,
    };
    if (trackingNumber) {
      orderData.delhivery_awb = trackingNumber;
      orderData.tracking_status = deliveryStatus;
    }
    if (deliveryStatus === 'delivered') {
      orderData.deliveredAt = order.deliveredAt || new Date();
    }

    await prisma.order.update({
      where: { id: order.id },
      data: orderData,
    }).catch((e: any) => console.error('[Fulfillment Webhook] Failed to update order:', e.message));
  }

  // 3. Update WebStoreOrder
  if (webStoreOrder) {
    const wsData: any = {
      fulfillmentStatus: fulfillmentStatus,
      deliveryStatus: deliveryStatus,
    };
    // Only overwrite tracking fields when we actually have a value — never null out a manually entered AWB
    if (trackingNumber) wsData.trackingNumber = trackingNumber;
    if (trackingUrl) wsData.trackingUrl = trackingUrl;
    if (deliveryStatus === 'delivered') wsData.deliveredAt = webStoreOrder.deliveredAt || new Date();
    if (!webStoreOrder.shopifyOrderId) {
      wsData.shopifyOrderId = shopifyOrderId;
    }

    await prisma.webStoreOrder.update({
      where: { id: webStoreOrder.id },
      data: wsData,
    }).catch((e: any) => console.error('[Fulfillment Webhook] Failed to update webStoreOrder:', e.message));
  }
}

