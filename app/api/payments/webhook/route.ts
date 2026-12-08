/**
 * POST /api/payments/webhook — Razorpay Webhook Handler
 * 
 * Validates signature, stores event for idempotency,
 * and processes payment.captured, payment.failed, refund.created events.
 * 
 * This endpoint is NOT protected by session auth — it uses
 * webhook signature validation instead (excluded from middleware matcher).
 */

import { restoreCheckoutAttempt } from "@/lib/services/checkoutAttempts";
import { NextResponse, NextRequest } from "next/server";
import crypto from "crypto";
import prisma from "@/lib/db";
import { createCustomer } from "@/lib/shopify-admin";
import { syncOrderToShopify } from "@/lib/services/shopifyOrderSyncService";
import {
  isSparseShippingAddress,
  pickRicherShippingAddress,
} from "@/lib/order-shipping-address";
import {
  razorpayWebhookEventKey,
  claimRazorpayWebhookEvent,
  nextOrderStatusOnCapture,
  capturedAmountCheck,
  underpaidAlertHtml,
  orphanRecoveryFailedAlertHtml,
} from "@/lib/razorpay-webhook-events";
import { isPaidLikeStatus } from "@/lib/payment-status";
import { recoverOrphanedRazorpayOrder } from "@/lib/services/razorpayRecoveryService";
import { sendConfirmationForReconciledOrder } from "@/lib/services/orderConfirmationNotice";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    // Read raw body BEFORE parsing
    const rawBody = await req.text();
    const signature = req.headers.get("x-razorpay-signature") || "";
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

    // Validate webhook signature
    if (!webhookSecret) {
      console.error("[Razorpay Webhook] RAZORPAY_WEBHOOK_SECRET not configured");
      return NextResponse.json({ error: "Webhook not configured" }, { status: 500 });
    }

    const expectedSignature = crypto
      .createHmac("sha256", webhookSecret)
      .update(rawBody)
      .digest("hex");

    try {
      const sigBuf = Buffer.from(signature, "utf-8");
      const expBuf = Buffer.from(expectedSignature, "utf-8");
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        console.error("[Razorpay Webhook] Invalid signature");
        return NextResponse.json({ error: "Invalid webhook signature" }, { status: 400 });
      }
    } catch {
      return NextResponse.json({ error: "Invalid webhook signature" }, { status: 400 });
    }

    // Parse payload after signature validation
    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }

    const eventType = payload.event;
    const eventId = payload.payload?.payment?.entity?.id || 
                    payload.payload?.refund?.entity?.id ||
                    `rp_${Date.now()}`;

    // Idempotency: insert-first claim on a unique event key shared with
    // /api/webhooks/razorpay (same WebhookEvent table), so a redelivered or
    // concurrent duplicate — on either endpoint — is acknowledged, not re-run.
    const eventKey = razorpayWebhookEventKey(req, eventType, eventId);
    const claim = await claimRazorpayWebhookEvent({ eventType, eventKey, payload: rawBody });
    if (claim.duplicate) {
      console.log(`[Razorpay Webhook] Event already processed: ${eventType} (${eventId}, ${claim.reason})`);
      return NextResponse.json({ success: true, message: "Already processed" });
    }
    const webhookEvent = claim.record;

    // Process events
    try {
      if (eventType === "payment.captured") {
        const payment = payload.payload?.payment?.entity;
        const razorpayOrderId = payment?.order_id;
        const razorpayPaymentId = payment?.id;

        if (razorpayOrderId) {
          await restoreCheckoutAttempt(razorpayOrderId);
          const order = await prisma.order.findFirst({
            where: { razorpayOrderId },
            include: { 
              items: true, 
              customer: true,
            },
          });

          if (order) {
            // Payment-id idempotency, on top of the eventKey claim (same rule as
            // /api/webhooks/razorpay): if this exact payment is already recorded on a
            // paid-like order — by /complete, the other webhook route or the
            // reconciliation job — there is nothing left to do. Re-read for a writer
            // that finished a moment ago.
            const recorded = await prisma.order.findUnique({
              where: { id: order.id },
              select: { razorpayPaymentId: true, paymentStatus: true },
            });
            if (recorded?.razorpayPaymentId === razorpayPaymentId && isPaidLikeStatus(recorded.paymentStatus)) {
              console.log(`[Razorpay Webhook] Payment ${razorpayPaymentId} already recorded on order ${order.id} (${recorded.paymentStatus}); nothing to do`);
              await prisma.webhookEvent.update({
                where: { id: webhookEvent.id },
                data: { orderId: order.id, processed: true, processedAt: new Date() },
              });
              return NextResponse.json({ success: true, alreadyRecorded: true, reason: 'payment_already_recorded' });
            }

            // Detect if this is a COD order (case-insensitive check on method, tags, and note)
            const isCodOrder = (
              (order.paymentMethod || '').toLowerCase() === 'cod' ||
              (order.tags || '').toLowerCase().includes('cod') ||
              (order.note || '').toLowerCase().includes('cod order') ||
              (order.note || '').toLowerCase().includes('upfront fee paid')
            );

            // Update address only when Razorpay provides a richer one than we already have.
            // Sparse Razorpay shipping (empty line1) used to wipe a good checkout address.
            let addressToUse: any = null;
            if (payment.shipping_address) {
              const sa = payment.shipping_address;
              const razorpayAddress = {
                name: payment.customer_name || order.customer?.name || "Customer",
                phone: payment.customer_contact || order.customer?.phone || "",
                email: payment.customer_email || order.customer?.email || "",
                street: sa.line1 || "",
                address2: sa.line2 || "",
                city: sa.city || "",
                state: sa.state || "",
                zip: sa.postal_code || "",
                country: sa.country || "India",
              };

              const chosen = pickRicherShippingAddress(order.shippingAddress, razorpayAddress);
              if (!isSparseShippingAddress(chosen)) {
                addressToUse = chosen;
              } else if (order.shippingAddress) {
                try {
                  addressToUse = JSON.parse(order.shippingAddress);
                } catch {
                  addressToUse = null;
                }
              }
            } else if (order.shippingAddress) {
              try {
                addressToUse = JSON.parse(order.shippingAddress);
              } catch {}
            }

            const { isCapturedPaymentEntity, paymentAmountRupees } = await import('@/lib/razorpay-payment');
            const { getConfiguredCodUpfrontAmount, DEFAULT_COD_UPFRONT_AMOUNT } = await import('@/lib/cod-upfront');
            const expectedCod = isCodOrder
              ? await getConfiguredCodUpfrontAmount().catch(() => DEFAULT_COD_UPFRONT_AMOUNT)
              : 0;

            if (
              !isCapturedPaymentEntity(payment, {
                minRupees: isCodOrder ? expectedCod : 0,
                orderId: razorpayOrderId,
              })
            ) {
              console.warn(
                `[Razorpay Webhook] Skipping mark-paid for ${razorpayPaymentId}: not a verified capture`
              );
              await prisma.webhookEvent.update({
                where: { id: webhookEvent.id },
                data: { processed: true, processedAt: new Date() },
              });
              return NextResponse.json({ success: true, message: 'Payment not captured — not marking paid' });
            }

            const capturedRupees = paymentAmountRupees(payment);

            // Prepaid: compare the capture with the order total. A short capture is
            // recorded as partially_paid + underpaid and held for review (Shopify
            // sync blocked) instead of a clean "paid".
            const amountCheck = capturedAmountCheck(payment, order, { isCod: isCodOrder, codUpfrontRupees: expectedCod });
            const alreadyPaid = ['paid', 'cod_upfront_paid', 'partially_paid'].includes(String(order.paymentStatus || '').toLowerCase());
            const underpaid = !alreadyPaid && !isCodOrder && amountCheck.underpaid;
            if (amountCheck.currencyMismatch) {
              console.warn(`[Razorpay Webhook] Captured currency ${payment.currency} differs from order currency ${order.currency}; amount not compared`);
            }

            // For COD orders: set cod_upfront_paid and preserve payment method
            // For prepaid orders: set paid (paymentMethod stays "razorpay"; the
            // Razorpay method — upi/card — is not an order payment method)
            const updateData: any = {
              paymentStatus: isCodOrder ? "cod_upfront_paid" : underpaid ? "partially_paid" : "paid",
              // Every pre-confirmation status (incl. payment_failed / FAILED from an
              // earlier attempt) becomes a live order on capture.
              status: nextOrderStatusOnCapture(order.status, isCodOrder),
              razorpayPaymentId,
              paymentCapturedAt: new Date(),
              paymentFailureReason: null,
              cancelledBy: null,
              cancelledAt: null,
              ...(isCodOrder
                ? {
                    codUpfrontPaid: capturedRupees,
                    codUpfrontPaymentId: razorpayPaymentId,
                  }
                : {}),
              ...(underpaid
                ? {
                    tags: [order.tags, 'underpaid', 'needs_review'].filter(Boolean).join(', '),
                    note: `${order.note ? `${order.note} | ` : ''}UNDERPAID: captured ₹${amountCheck.capturedRupees} vs expected ₹${amountCheck.expectedRupees} (Payment ID: ${razorpayPaymentId}) — held for review`,
                    shopifySyncStatus: 'needs_review',
                    shopifySyncError: 'Under-captured payment; held for review',
                  }
                : {}),
            };

            if (addressToUse) {
              updateData.shippingAddress = JSON.stringify(addressToUse);
              updateData.billingAddress = JSON.stringify(addressToUse);
            }

            await prisma.order.update({
              where: { id: order.id },
              data: updateData,
            });

            if (underpaid) {
              console.error(`[Razorpay Webhook] Under-captured payment ${razorpayPaymentId}: ₹${amountCheck.capturedRupees} of ₹${amountCheck.expectedRupees} — order ${order.id} held for review`);
              void import('@/lib/services/zohoMailService')
                .then(({ notifyAdminTeam }) => notifyAdminTeam(
                  '⚠️ Under-captured Razorpay payment held for review',
                  underpaidAlertHtml({
                    orderId: order.id,
                    orderNumber: order.internalOrderNumber,
                    razorpayOrderId,
                    razorpayPaymentId,
                    capturedRupees: amountCheck.capturedRupees,
                    expectedRupees: amountCheck.expectedRupees,
                    currency: order.currency,
                    source: '/api/payments/webhook',
                  })
                ))
                .catch((alertErr: any) => console.warn('[Razorpay Webhook] Underpaid alert failed:', alertErr?.message));
            }

            console.log(`[Razorpay Webhook] payment.captured → Order ${order.id} marked ${isCodOrder ? 'cod_upfront_paid' : 'paid'}`);

            // Confirmation parity: confirmed here, not by /complete, so the customer
            // has had no "order confirmed" email (a later /complete replay for the
            // same payment sends none). Once per order; not awaited.
            if (!alreadyPaid) {
              void sendConfirmationForReconciledOrder(order.id, 'payments/webhook')
                .then((r) => { if (r.status !== 'sent') console.log(`[Razorpay Webhook] Confirmation email ${r.status}${'reason' in r ? ` (${r.reason})` : ''} for ${order.id}`); })
                .catch((mailErr: any) => console.warn('[Razorpay Webhook] Confirmation email failed:', mailErr?.message));
            }

            // Tracking only (no effect on payment / order logic): the verified
            // capture is a completed purchase, so report it to Snapchat even when
            // the shopper never returns to the site. Same calls as
            // /api/webhooks/razorpay; the delivery ledger guarantees one send per
            // order across both endpoints, checkout and the retry job. Not
            // awaited and fully guarded: it cannot delay or fail this webhook.
            const paidOrderId = order.id;
            // Meta Purchase: same call as /api/webhooks/razorpay; idempotent through the
            // ledger (one send per order across checkout, both webhooks and the cron).
            void import('@/lib/meta/purchase-server')
              .then(({ emitMetaPurchase }) => emitMetaPurchase(paidOrderId, undefined, { paymentConfirmed: true }))
              .catch((metaErr: any) => { console.warn('[Razorpay Webhook] Meta purchase emit failed:', metaErr?.message); });
            void (async () => {
              try {
                const { emitSnapPurchase } = await import('@/lib/snap/purchase-server');
                const { emitSnapAppPurchase } = await import('@/lib/snap/app-purchase-server');
                await emitSnapPurchase(paidOrderId, undefined, { paymentConfirmed: true });
                await emitSnapAppPurchase(paidOrderId, { paymentConfirmed: true });
              } catch (snapErr: any) {
                console.warn('[Razorpay Webhook] Snap purchase emit failed:', snapErr?.message);
              }
            })();

            // Sync corresponding WebStoreOrder to keep both models in sync
            try {
              const wsOrder = await prisma.webStoreOrder.findFirst({
                where: { razorpayOrderId },
              });
              if (wsOrder) {
                await prisma.webStoreOrder.update({
                  where: { id: wsOrder.id },
                  data: {
                    paymentStatus: isCodOrder ? "cod_upfront_paid" : "paid",
                    razorpayPaymentId,
                    paymentFailureReason: null,
                    ...(isCodOrder ? {
                      codUpfrontPaid: capturedRupees,
                      codUpfrontPaymentId: razorpayPaymentId,
                    } : {}),
                  },
                });
                console.log(`[Razorpay Webhook] WebStoreOrder ${wsOrder.id} synced to ${isCodOrder ? 'cod_upfront_paid' : 'paid'}`);
              }
            } catch (wsErr: any) {
              console.error('[Razorpay Webhook] WebStoreOrder sync error:', wsErr.message);
            }

            // Mark corresponding Cart as converted
            const matchCart = (order.tags || "").match(/cart-([A-Za-z0-9_-]+)/);
            const cartIdTag = matchCart ? matchCart[1] : null;
            try {
              let targetCartId = cartIdTag;
              if (!targetCartId) {
                const matched = await prisma.cart.findFirst({
                  where: {
                    convertedOrderId: null,
                    status: { not: "converted" },
                    OR: [
                      ...(order.customerId ? [{ customerId: order.customerId }] : [])
                    ]
                  },
                  orderBy: { lastActivityAt: "desc" }
                });
                if (matched) targetCartId = matched.id;
              }

              if (targetCartId) {
                const { linkCartToOrderSafe } = await import('@/lib/cartConversion');
                await linkCartToOrderSafe(targetCartId, order.id);
              }
            } catch (cartErr: any) {
              if (cartErr?.code !== 'P2002') {
                console.warn("[Razorpay Webhook] Cart conversion update failed:", cartErr.message);
              }
            }

            // Sync to Shopify if not already synced. Not awaited: Razorpay expects the
            // 2xx within 5 s; the Shopify customer + order calls (retries, untimed)
            // used to hold the response. The sync is idempotent and the cron retries it.
            if (!underpaid && (!order.shopifyOrderId || order.shopifySyncStatus !== "synced")) {
              void (async () => {
                try {
                  console.log(`[Razorpay Webhook] Syncing CartRecovery order ${order.id} to Shopify...`);

                  let shopifyCustomerId = order.customer?.shopifyId;
                  if (!shopifyCustomerId || shopifyCustomerId.startsWith('temp_')) {
                    try {
                      const sCustomer = await createCustomer({
                        first_name: addressToUse?.name?.split(' ')[0] || order.customer?.name || "Customer",
                        last_name: addressToUse?.name?.split(' ').slice(1).join(' ') || ".",
                        email: addressToUse?.email || order.customer?.email,
                        phone: addressToUse?.phone || order.customer?.phone,
                        verified_email: true,
                      });
                      shopifyCustomerId = sCustomer.id.toString();
                      await prisma.customer.update({
                        where: { id: order.customerId },
                        data: { shopifyId: shopifyCustomerId }
                      });
                    } catch (custErr: any) {
                      console.error("[Razorpay Webhook] Shopify customer sync failed:", custErr.message);
                    }
                  }

                  const syncRes = await syncOrderToShopify(order.id, { extraTags: ['CartRecovery'] });
                  if (syncRes.success) {
                    console.log(`[Razorpay Webhook] Successfully synced Shopify order ${syncRes.shopifyOrderId} for recovered cart`);
                  } else {
                    console.error(`[Razorpay Webhook] Failed to sync recovered order to Shopify:`, syncRes.error);
                  }
                } catch (syncErr: any) {
                  console.error(`[Razorpay Webhook] Failed to sync recovered order to Shopify:`, syncErr?.message);
                }
              })();
            }

            // Update corresponding MobileOrder status
            const match = (order.tags || '').match(/zb-order-([A-Za-z0-9-]+)/);
            const mobileOrderNumber = match ? match[1] : order.shopifyOrderId?.replace(/^#/, '');
            if (mobileOrderNumber) {
              try {
                await prisma.mobileOrder.updateMany({
                  where: { orderNumber: mobileOrderNumber },
                  data: {
                    status: 'synced',
                    paymentStatus: 'paid',
                    paymentId: razorpayPaymentId,
                    syncedAt: new Date(),
                    tags: `${order.tags || ''}, synced`,
                  }
                });
                console.log(`[Razorpay Webhook] MobileOrder ${mobileOrderNumber} status updated to synced`);
              } catch (moErr: any) {
                console.warn('[Razorpay Webhook] Failed to update corresponding MobileOrder:', moErr.message);
              }
            }

            // ─── AUTO-SHIPMENT DISABLED ───────────────────────────────────────────────
            // Shiprocket AWB is no longer auto-assigned on payment capture.
            // AWB must be generated manually from the Zica Bella dashboard
            // after entering the correct parcel weight and dimensions.
            console.log(`[Razorpay Webhook] Skipping auto-shipment for order ${order.id} — manual AWB required from dashboard.`);
          } else {
            // No local order for a captured payment. This route used to answer 200
            // and mark the event processed, so the money vanished from every view
            // until someone opened Admin → Transactions. Do what /api/webhooks/razorpay
            // does: create the placeholder order (held for review, ops alerted). The
            // event is marked processed only when that succeeds; a failure answers
            // 5xx so Razorpay redelivers.
            const { isCapturedPaymentEntity } = await import('@/lib/razorpay-payment');
            if (!isCapturedPaymentEntity(payment, { orderId: razorpayOrderId })) {
              console.warn(`[Razorpay Webhook] Orphan payment ${razorpayPaymentId} is not a verified capture; not recovering`);
            } else {
              console.warn(`[Razorpay Webhook] No local Order for captured Razorpay order ${razorpayOrderId}; initiating recovery`);
              const recoveryResult = await recoverOrphanedRazorpayOrder({
                razorpayOrderId,
                razorpayPaymentId,
                webhookEventId: webhookEvent.id,
                triggerSource: 'webhook',
              });
              if (!recoveryResult.success) {
                console.error('[Razorpay Webhook] CRITICAL: payment captured but order recovery failed', {
                  razorpayOrderId,
                  razorpayPaymentId,
                  error: recoveryResult.error,
                });
                try {
                  const { notifyAdminTeam } = await import('@/lib/services/zohoMailService');
                  await notifyAdminTeam(
                    '🚨 CRITICAL: Razorpay Payment Captured but Order Recovery Failed',
                    orphanRecoveryFailedAlertHtml({
                      razorpayOrderId,
                      razorpayPaymentId,
                      amountRupees: Number(payment.amount || 0) / 100,
                      contact: payment.email || payment.contact || null,
                      error: recoveryResult.error,
                      source: '/api/payments/webhook',
                    })
                  );
                } catch (alertErr: any) {
                  console.error('[Razorpay Webhook] Failed to send admin alert email:', alertErr?.message);
                }
                return NextResponse.json(
                  { error: 'Order recovery failed', details: recoveryResult.error },
                  { status: 500 }
                );
              }
            }
          }
        }
      } else if (eventType === "payment.failed") {
        const payment = payload.payload?.payment?.entity;
        const razorpayOrderId = payment?.order_id;
        const failureReason = payment?.error_description || payment?.error_reason || payment?.error_code || "Payment failed";
        const rawCode = String(payment?.error_code || "").toUpperCase();
        const rawDesc = String(payment?.error_description || "").toLowerCase();
        const isCancelledByUser = rawCode === "BAD_REQUEST_ERROR" && (rawDesc.includes("cancel") || rawDesc.includes("dismissed") || rawDesc.includes("closed"));

        if (razorpayOrderId) {
          // Check if any matching order is COD — don't overwrite paymentMethod
          const matchingOrders = await prisma.order.findMany({
            where: { razorpayOrderId },
            select: { id: true, paymentMethod: true, paymentStatus: true },
          });

          for (const mOrder of matchingOrders) {
            // Don't overwrite already-confirmed payments
            const currentStatus = (mOrder.paymentStatus || '').toLowerCase();
            if (currentStatus === 'paid' || currentStatus === 'cod_upfront_paid') {
              console.log(`[Razorpay Webhook] Skipping payment.failed for already-paid order ${mOrder.id}`);
              continue;
            }

            await prisma.order.update({
              where: { id: mOrder.id },
              data: {
                paymentStatus: isCancelledByUser ? "cancelled" : "failed",
                paymentFailureReason: isCancelledByUser ? "payment_cancelled_by_user" : failureReason,
                status: isCancelledByUser ? "cancelled" : "payment_failed",
              },
            });
          }

          // Sync to WebStoreOrder
          try {
            const wsOrders = await prisma.webStoreOrder.findMany({
              where: { razorpayOrderId },
            });
            for (const ws of wsOrders) {
              const currentWsStatus = (ws.paymentStatus || '').toLowerCase();
              if (currentWsStatus === 'paid' || currentWsStatus === 'cod_upfront_paid') continue;
              await prisma.webStoreOrder.update({
                where: { id: ws.id },
                data: {
                  paymentStatus: isCancelledByUser ? "cancelled" : "failed",
                  paymentFailureReason: isCancelledByUser ? "payment_cancelled_by_user" : failureReason,
                },
              });
            }
          } catch (wsErr: any) {
            console.error('[Razorpay Webhook] WebStoreOrder failed-sync error:', wsErr.message);
          }

          console.log(`[Razorpay Webhook] payment.failed → Order with razorpay_order_id ${razorpayOrderId} (${isCancelledByUser ? 'cancelled_by_user' : 'failed'})`);
        }
      } else if (eventType === "refund.created") {
        const refund = payload.payload?.refund?.entity;
        const paymentId = refund?.payment_id;

        if (paymentId) {
          // refund.created only means a refund was initiated; the money is back
          // with the customer on refund.processed (handled by /api/webhooks/razorpay,
          // which also maps created → partial_refund). Keep the vocabularies aligned.
          await prisma.order.updateMany({
            where: { razorpayPaymentId: paymentId },
            data: { paymentStatus: "partial_refund" },
          });
          console.log(`[Razorpay Webhook] refund.created → Order with payment_id ${paymentId} marked partial_refund`);
        }
      }

      // Mark event as processed
      await prisma.webhookEvent.update({
        where: { id: webhookEvent.id },
        data: { processed: true, processedAt: new Date() },
      });
    } catch (processErr: any) {
      console.error("[Razorpay Webhook] Processing error:", processErr.message);
      // The event row stays processed=false. Answer 5xx so Razorpay redelivers
      // (a 200 here used to silently drop the event: no retry, no replayer).
      return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error("[Razorpay Webhook] Fatal error:", error.message);
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
  }
}
