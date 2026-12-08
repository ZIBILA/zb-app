import { restoreCheckoutAttempt } from '@/lib/services/checkoutAttempts';
import { NextResponse } from 'next/server';
import crypto from 'crypto';
import prisma from '@/lib/db';
import { paymentLog } from '@/lib/payment-logger';
import { recoverOrphanedRazorpayOrder } from '@/lib/services/razorpayRecoveryService';
import { notifyAdminTeam } from '@/lib/services/zohoMailService';
import { assignUniversalOrderNumber, assignFailedOrderNumber, isFailedPrefixNumber } from '@/lib/orderNumber';
import {
  razorpayWebhookEventKey,
  claimRazorpayWebhookEvent,
  nextOrderStatusOnCapture,
  capturedAmountCheck,
  underpaidAlertHtml,
  orphanRecoveryFailedAlertHtml,
} from '@/lib/razorpay-webhook-events';
import { getConfiguredCodUpfrontAmount, DEFAULT_COD_UPFRONT_AMOUNT } from '@/lib/cod-upfront';
import { isPaidLikeStatus } from '@/lib/payment-status';
import { sendConfirmationForReconciledOrder } from '@/lib/services/orderConfirmationNotice';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    const payload = await req.text();
    const signature = req.headers.get('x-razorpay-signature');
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

    if (!signature || !webhookSecret) {
      paymentLog('warn', 'webhook', { message: 'Missing signature or webhook secret' });
      return NextResponse.json({ error: 'Unauthorized: Missing signature or secret' }, { status: 401 });
    }

    // 1. Verify signature: HMAC-SHA256 of the raw body with the webhook secret,
    // compared in constant time (the SDK helper uses a plain string compare).
    let isValid = false;
    try {
      const expected = crypto.createHmac('sha256', webhookSecret).update(payload).digest('hex');
      const sigBuf = Buffer.from(signature, 'utf-8');
      const expBuf = Buffer.from(expected, 'utf-8');
      isValid = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
    } catch {
      isValid = false;
    }

    if (!isValid) {
      paymentLog('error', 'webhook', { message: 'Invalid webhook signature' });
      return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
    }

    const eventData = JSON.parse(payload);
    const eventType = eventData.event;
    const data = eventData.payload;
    const eventId = data?.payment?.entity?.id || data?.refund?.entity?.id || 'unknown';

    // 2+3. Idempotency: insert-first claim on a unique event key (Razorpay's
    // x-razorpay-event-id when present, else `${event}:${entity id}`), which also
    // records the raw event for audit. Redelivered and concurrent duplicates are
    // acknowledged without being processed again.
    const eventKey = razorpayWebhookEventKey(req, eventType, eventId);
    const claim = await claimRazorpayWebhookEvent({ eventType, eventKey, payload });
    if (claim.duplicate) {
      paymentLog('info', 'webhook', { message: `Duplicate webhook event skipped (${claim.reason})`, eventId, eventType });
      return NextResponse.json({ success: true, duplicate: true }, { status: 200 });
    }
    const webhookRecord = claim.record;

    paymentLog('info', 'webhook', { message: `Received event: ${eventType}`, eventId });

    // 4. Process specific webhook events
    //
    // payment.authorized means the bank has only RESERVED the money; it is not
    // collected and is auto-refunded if never captured. It must not mark an
    // order paid, recover an order, or count as a conversion (Meta/Snap).
    // Orders become paid on payment.captured / order.paid only.
    if (eventType === 'payment.authorized') {
      paymentLog('info', 'webhook', {
        message: 'payment.authorized received — not treated as paid; waiting for payment.captured / order.paid',
        eventId,
      });
      await prisma.webhookEvent.update({
        where: { id: webhookRecord.id },
        data: { processed: true, processedAt: new Date() },
      });
      return NextResponse.json({ success: true, ignored: 'payment.authorized is not a completed payment' });
    }

    if (eventType === 'payment.captured' || eventType === 'order.paid') {
      const payment = data.payment?.entity;
      if (!payment) {
        return NextResponse.json({ success: true, message: 'No payment entity in payload' });
      }

      const razorpayOrderId = payment.order_id || payment.notes?.order_id || payment.notes?.razorpay_order_id;
      const razorpayPaymentId = payment.id;

      if (!razorpayOrderId) {
        paymentLog('warn', 'webhook', { message: 'Received payment without order_id', razorpayPaymentId });
        return NextResponse.json({ success: true, message: 'No order ID found' });
      }

      await restoreCheckoutAttempt(razorpayOrderId);

      // Check if order exists in local DB
      const order = await prisma.order.findUnique({
        where: { razorpayOrderId },
        include: { items: true },
      });

      if (order) {
        // Payment-id idempotency, on top of the eventKey claim: payment.captured and
        // order.paid arrive as two events for one payment, and /complete or the
        // reconciliation job may have recorded this exact payment already. Re-read
        // so a writer that finished a moment ago is seen too.
        const recorded = await prisma.order.findUnique({
          where: { id: order.id },
          select: { razorpayPaymentId: true, paymentStatus: true },
        });
        if (recorded?.razorpayPaymentId === razorpayPaymentId && isPaidLikeStatus(recorded.paymentStatus)) {
          paymentLog('info', 'webhook', {
            message: `Payment ${razorpayPaymentId} already recorded on order ${order.id} (${recorded.paymentStatus}); nothing to do`,
            orderId: order.id,
            razorpayPaymentId,
          });
          await prisma.webhookEvent.update({
            where: { id: webhookRecord.id },
            data: { orderId: order.id, processed: true, processedAt: new Date() },
          });
          // Not `duplicate`: that flag means "same delivery seen twice" (eventKey);
          // this is a different event about a payment already on the order.
          return NextResponse.json({ success: true, alreadyRecorded: true, reason: 'payment_already_recorded' });
        }

        // Path A: Order exists — update status
        // Canonical COD vocabulary: cod_upfront_paid (not partially_paid)
        const isCOD =
          (order.paymentMethod || "").toLowerCase().trim() === "cod" ||
          (order.tags || "").toLowerCase().includes("cod") ||
          (order.note || "").toLowerCase().includes("cod order");
        const targetPaymentStatus = isCOD ? "cod_upfront_paid" : "paid";
        const isAlreadyPaid = order.paymentStatus === 'paid' || order.paymentStatus === 'partially_paid' || order.paymentStatus === 'cod_upfront_paid';

        // Captured amount vs what the order expects (prepaid total / COD upfront fee).
        // The webhook used to mark any capture "paid" regardless of amount.
        const expectedCodUpfront = isCOD
          ? await getConfiguredCodUpfrontAmount().catch(() => DEFAULT_COD_UPFRONT_AMOUNT)
          : 0;
        const amountCheck = capturedAmountCheck(payment, order, { isCod: isCOD, codUpfrontRupees: expectedCodUpfront });
        if (amountCheck.currencyMismatch) {
          paymentLog('warn', 'webhook', {
            message: `Captured currency ${payment.currency} differs from order currency ${order.currency}; amount not compared`,
            orderId: order.id,
            razorpayPaymentId,
          });
        }
        if (!isAlreadyPaid && isCOD && amountCheck.underpaid) {
          // COD: the upfront fee was not collected in full — same rule as /api/payments/webhook.
          paymentLog('warn', 'webhook', {
            message: `COD upfront capture ₹${amountCheck.capturedRupees} below configured fee ₹${amountCheck.expectedRupees}; order left pending`,
            orderId: order.id,
            razorpayPaymentId,
          });
          await prisma.webhookEvent.update({
            where: { id: webhookRecord.id },
            data: { orderId: order.id, processed: true, processedAt: new Date() },
          });
          return NextResponse.json({ success: true, message: 'COD upfront fee not fully captured — order not confirmed' });
        }
        const underpaid = !isAlreadyPaid && !isCOD && amountCheck.underpaid;
        const finalPaymentStatus = underpaid ? 'partially_paid' : targetPaymentStatus;

        if (!isAlreadyPaid) {
          const currentTags = order.tags || '';
          const cleanedTags = currentTags
            .split(',')
            .map((t: string) => t.trim())
            .filter((t: string) => Boolean(t) && t !== 'payment_pending' && t !== 'Order creation in process')
            .concat(isCOD ? ['cod_upfront_paid'] : underpaid ? ['underpaid', 'needs_review'] : ['paid'])
            .filter((v: string, i: number, a: string[]) => a.indexOf(v) === i)
            .join(', ');
          const underpaidNote = underpaid
            ? `${order.note ? `${order.note} | ` : ''}UNDERPAID: captured ₹${amountCheck.capturedRupees} vs expected ₹${amountCheck.expectedRupees} (Payment ID: ${razorpayPaymentId}) — held for review`
            : null;

          await prisma.order.update({
            where: { id: order.id },
            data: {
              paymentStatus: finalPaymentStatus,
              razorpayPaymentId,
              paymentCapturedAt: new Date(),
              // Every pre-confirmation status (incl. FAILED / payment_failed from an
              // earlier attempt on the same Razorpay order) becomes a live order.
              status: nextOrderStatusOnCapture(order.status, isCOD),
              cancelledBy: null,
              cancelledAt: null,
              paymentFailureReason: null,
              tags: cleanedTags,
              note: isCOD
                ? `COD Order (₹${payment.amount / 100} upfront fee paid via Razorpay - Payment ID: ${razorpayPaymentId}) | InternalOrderId: ${order.id}`
                : underpaidNote ?? order.note,
              ...(underpaid ? {
                // Hold the Shopify order until someone reviews the short capture.
                shopifySyncStatus: 'needs_review',
                shopifySyncError: 'Under-captured payment; held for review',
              } : {}),
              ...(isCOD ? {
                codUpfrontPaid: Number(payment.amount / 100) || Number((order as any).codUpfrontPaid) || 0,
                codUpfrontPaymentId: razorpayPaymentId,
              } : {}),
            },
          });

          // Keep the WebStoreOrder mirror in step. It was left "cancelled" when the shopper closed the Razorpay window
          // before this capture arrived, and customer pages showed that.
          await prisma.webStoreOrder.updateMany({
            where: {
              OR: [
                { razorpayOrderId },
                ...(order.internalOrderNumber ? [{ orderNumber: order.internalOrderNumber }] : []),
              ],
              paymentStatus: { notIn: ['paid', 'cod_upfront_paid', 'partially_paid', 'refunded', 'partially_refunded'] },
            },
            data: { paymentStatus: finalPaymentStatus, razorpayPaymentId, paymentFailureReason: null },
          }).catch((wsErr: any) => console.warn('[Razorpay Webhook] WebStoreOrder mirror update failed:', wsErr?.message));

          if (underpaid) {
            paymentLog('error', 'webhook', {
              message: `Under-captured payment: ₹${amountCheck.capturedRupees} of ₹${amountCheck.expectedRupees}; order marked partially_paid + needs_review`,
              orderId: order.id,
              razorpayPaymentId,
            });
            void notifyAdminTeam(
              '⚠️ Under-captured Razorpay payment held for review',
              underpaidAlertHtml({
                orderId: order.id,
                orderNumber: order.internalOrderNumber,
                razorpayOrderId,
                razorpayPaymentId,
                capturedRupees: amountCheck.capturedRupees,
                expectedRupees: amountCheck.expectedRupees,
                currency: order.currency,
                source: '/api/webhooks/razorpay',
              })
            ).catch((alertErr: any) => console.warn('[Razorpay Webhook] Underpaid alert failed:', alertErr?.message));
          }

          // Promote: if order has a failed/pending prefix number, assign a real ZB number
          if (isFailedPrefixNumber(order.internalOrderNumber)) {
            try {
              const oldNumber = order.internalOrderNumber;
              const newNumber = await assignUniversalOrderNumber(prisma);
              const previousNumbers = [order.previousOrderNumbers, oldNumber].filter(Boolean).join(',');
              const promoted = await prisma.order.updateMany({
                where: {
                  id: order.id,
                  internalOrderNumber: oldNumber,
                },
                data: {
                  internalOrderNumber: newNumber,
                  previousOrderNumbers: previousNumbers || null,
                  tags: (cleanedTags || '').replace(`zb-order-${oldNumber}`, `zb-order-${newNumber}`),
                },
              });

              if (promoted.count === 0) {
                const freshOrder = await prisma.order.findUnique({
                  where: { id: order.id },
                  select: { internalOrderNumber: true }
                });
                paymentLog('info', 'webhook', {
                  message: `Skipping promotion — another process already promoted ${oldNumber} → ${freshOrder?.internalOrderNumber}. Discarding minted ${newNumber}.`
                });
              } else {
                // Update matching WebStoreOrder
                await prisma.webStoreOrder.updateMany({
                  where: { orderNumber: oldNumber! },
                  data: { orderNumber: newNumber },
                });
                // Update matching MobileOrder
                await prisma.mobileOrder.updateMany({
                  where: { orderNumber: oldNumber! },
                  data: { orderNumber: newNumber },
                });
                paymentLog('info', 'webhook', {
                  message: `Promoted failed prefix order number ${oldNumber} → ${newNumber}`
                });
              }
            } catch (promoteErr: any) {
              console.error(`[Razorpay Webhook] Failed to promote order number:`, promoteErr.message);
            }
          }
        }

        // Always ensure WebStoreOrder reflects the captured payment and upfront fee
        const freshNumOrder = await prisma.order.findUnique({
          where: { id: order.id },
          select: { internalOrderNumber: true }
        });
        const currentOrderNum = freshNumOrder?.internalOrderNumber || order.internalOrderNumber;

        await prisma.webStoreOrder.updateMany({
          where: {
            OR: [
              { razorpayOrderId },
              ...(currentOrderNum ? [{ orderNumber: currentOrderNum }] : []),
              ...(order.internalOrderNumber ? [{ orderNumber: order.internalOrderNumber }] : [])
            ]
          },
          data: {
            paymentStatus: finalPaymentStatus,
            razorpayPaymentId,
            ...(isCOD ? {
              codUpfrontPaid: Number(payment.amount / 100) || 0,
              codUpfrontPaymentId: razorpayPaymentId,
              notes: `COD Order (₹${payment.amount / 100} upfront fee paid via Razorpay) | Order: ${currentOrderNum || order.id}`
            } : {})
          },
        });

        // Ensure payment row exists
        const existingPayment = await prisma.payment.findFirst({
          where: { orderId: order.id, gateway: 'razorpay' },
        });

        if (!existingPayment) {
          await prisma.payment.create({
            data: {
              orderId: order.id,
              customerId: order.customerId,
              amount: payment.amount / 100,
              type: 'CAPTURE',
              status: 'success',
              gateway: 'razorpay',
            },
          });
        }

        // Fallback Shopify sync if not yet synced to Shopify and not currently syncing.
        // Not awaited: Razorpay expects the 2xx within 5 s and the Shopify REST call
        // (4 retries, untimed) used to hold the response → redeliveries. The sync is
        // idempotent (atomic claim + Idempotency-Key) and the 30-min cron retries it.
        const freshOrderForShopify = await prisma.order.findUnique({
          where: { id: order.id },
          select: { shopifyOrderId: true, shopifySyncStatus: true }
        });
        if (
          (!freshOrderForShopify?.shopifyOrderId ||
            freshOrderForShopify.shopifyOrderId.startsWith('local_') ||
            freshOrderForShopify.shopifyOrderId.startsWith('app_pending_')) &&
          freshOrderForShopify?.shopifySyncStatus !== 'syncing' &&
          freshOrderForShopify?.shopifySyncStatus !== 'needs_review'
        ) {
          void import('@/lib/services/shopifyOrderSyncService')
            .then(({ syncOrderToShopify }) => syncOrderToShopify(order.id))
            .catch((syncErr: any) => {
              console.error('[Razorpay Webhook] Shopify fallback sync error:', syncErr?.message);
            });
        }

        paymentLog('info', 'webhook', { message: `Order ${order.id} marked as ${finalPaymentStatus}`, orderId: order.id });

        // Meta CAPI Purchase safety net for orders whose browser never reached
        // checkout/complete. Only payment.captured / order.paid reach this point.
        // Idempotent with checkout/complete and the retry cron via the delivery
        // ledger (one send per order, even though both captured and order.paid
        // arrive). It re-checks paymentStatus (paid / cod_upfront_paid) and uses
        // the browser context recorded at Razorpay pre-create; no request-derived
        // signals here, because this request comes from Razorpay, not the shopper.
        // Not awaited (as on main): the Graph call must not delay the webhook response.
        // A send interrupted mid-flight is safe — the ledger row's lease expires and the
        // retry cron resends it; a row never created is found by the recovery scan.
        void import('@/lib/meta/purchase-server')
          .then(({ emitMetaPurchase }) => emitMetaPurchase(order.id, undefined, { paymentConfirmed: true }))
          .catch((metaErr: any) => {
            console.warn('[Razorpay Webhook] Meta CAPI Purchase dispatch failed:', metaErr?.message);
          });

        // Snap CAPI Purchase safety net for orders whose browser/app never reached
        // checkout/complete. Idempotent with that path via the delivery ledger;
        // uses the click context recorded at Razorpay pre-create. Native-app and
        // unpaid orders are skipped inside emitSnapPurchase.
        // Not awaited, like the Meta send above: two sequential Snap calls (5 s
        // timeout each) must not hold the webhook response past Razorpay's limit and
        // trigger redeliveries. The ledger keeps an interrupted send safe.
        void (async () => {
          // Only captured / order.paid reach this point → payment is confirmed.
          // Web orders → website CAPI; native-app orders → MOBILE_APP CAPI.
          // Each function skips orders that are not its type.
          const { emitSnapPurchase } = await import('@/lib/snap/purchase-server');
          const { emitSnapAppPurchase } = await import('@/lib/snap/app-purchase-server');
          await emitSnapPurchase(order.id, undefined, { paymentConfirmed: true });
          await emitSnapAppPurchase(order.id, { paymentConfirmed: true });
        })().catch((snapErr: any) => {
          console.warn('[Razorpay Webhook] Snap Purchase dispatch failed:', snapErr?.message);
        });

        // Confirmation parity: this order was confirmed here, not by /complete, so
        // the customer has had no "order confirmed" email yet (and a later
        // /complete replay for the same payment sends none). Once per order; not
        // awaited, like the sends above.
        if (!isAlreadyPaid) {
          void sendConfirmationForReconciledOrder(order.id, 'webhooks/razorpay')
            .then((r) => { if (r.status !== 'sent') paymentLog('info', 'webhook', { message: `Confirmation email ${r.status}${'reason' in r ? ` (${r.reason})` : ''}`, orderId: order.id }); })
            .catch((mailErr: any) => console.warn('[Razorpay Webhook] Confirmation email failed:', mailErr?.message));
        }

        // Link WebhookEvent to Order
        await prisma.webhookEvent.update({
          where: { id: webhookRecord.id },
          data: { orderId: order.id, processed: true, processedAt: new Date() },
        });

      } else {
        // Path B: No Order exists — ORPHANED PAYMENT RECOVERY PATH
        paymentLog('warn', 'webhook', {
          message: `No local Order found for captured Razorpay order ${razorpayOrderId}. Initiating recovery...`,
          razorpayOrderId,
          razorpayPaymentId,
        });

        const recoveryResult = await recoverOrphanedRazorpayOrder({
          razorpayOrderId,
          razorpayPaymentId,
          webhookEventId: webhookRecord.id,
          triggerSource: 'webhook',
        });

        if (!recoveryResult.success) {
          const criticalErrorMsg = `[Razorpay Webhook] CRITICAL: payment captured but order recovery failed`;
          console.error(criticalErrorMsg, {
            razorpayOrderId,
            razorpayPaymentId,
            error: recoveryResult.error,
          });

          // Phase 2: Failure Alerting to Admin Team
          try {
            await notifyAdminTeam(
              `🚨 CRITICAL: Razorpay Payment Captured but Order Recovery Failed`,
              orphanRecoveryFailedAlertHtml({
                razorpayOrderId,
                razorpayPaymentId,
                amountRupees: payment.amount / 100,
                contact: payment.email || payment.contact || null,
                error: recoveryResult.error,
                source: '/api/webhooks/razorpay',
              })
            );
          } catch (alertErr: any) {
            console.error('[Razorpay Webhook] Failed to send admin alert email:', alertErr.message);
          }

          return NextResponse.json(
            { error: 'Order recovery failed', details: recoveryResult.error },
            { status: 500 }
          );
        }
      }
    } else if (eventType === 'payment.failed') {
      const payment = data.payment?.entity;
      const razorpayOrderId = payment?.order_id;
      const failureReason = payment?.error_description || payment?.error_code || payment?.error_reason || 'payment_failed';

      if (razorpayOrderId) {
        // A failed attempt must never downgrade an order another attempt already paid
        // (same Razorpay order: retry after a failure). Same guard as /api/payments/webhook.
        const CONFIRMED_PAYMENT_STATUSES = ['paid', 'cod_upfront_paid', 'partially_paid'];
        const updatedFailed = await prisma.order.updateMany({
          where: { razorpayOrderId, paymentStatus: { notIn: CONFIRMED_PAYMENT_STATUSES } },
          data: {
            paymentStatus: 'failed',
            status: 'FAILED',
            paymentFailureReason: failureReason,
          },
        });
        if (updatedFailed.count === 0) {
          paymentLog('info', 'webhook', { message: 'payment.failed ignored: order already confirmed by another attempt (or not found)', razorpayOrderId });
        }

        // Assign a ZBPF failed prefix number if the order doesn't have one yet
        try {
          const failedOrder = await prisma.order.findFirst({ where: { razorpayOrderId } });
          if (
            failedOrder &&
            !CONFIRMED_PAYMENT_STATUSES.includes(String(failedOrder.paymentStatus || '').toLowerCase()) &&
            !failedOrder.internalOrderNumber?.startsWith('ZBPF')
          ) {
            const oldNumber = failedOrder.internalOrderNumber;
            const failedNumber = await assignFailedOrderNumber(prisma, { cause: 'payment_failed' });
            const previousNumbers = [failedOrder.previousOrderNumbers, oldNumber].filter(Boolean).join(',');
            await prisma.order.update({
              where: { id: failedOrder.id },
              data: {
                internalOrderNumber: failedNumber,
                previousOrderNumbers: oldNumber ? (previousNumbers || null) : null,
              },
            });
          }
        } catch (failedNumErr: any) {
          console.error('[Razorpay Webhook] Failed to assign ZBPF number:', failedNumErr.message);
        }

        await prisma.webStoreOrder.updateMany({
          where: { razorpayOrderId, paymentStatus: { notIn: CONFIRMED_PAYMENT_STATUSES } },
          data: {
            paymentStatus: 'failed',
            paymentFailureReason: failureReason,
          },
        });
      }
    } else if (eventType === 'refund.processed' || eventType === 'refund.created' || eventType === 'refund.failed') {
      const refund = data.refund?.entity;
      const paymentId = refund?.payment_id;
      const refundStatus = eventType === 'refund.processed' ? 'processed' :
                          eventType === 'refund.failed' ? 'failed' : 'pending';

      if (paymentId) {
        const order = await prisma.order.findUnique({
          where: { razorpayPaymentId: paymentId },
          include: { returns: true },
        });

        if (order) {
          const newRefundStatus =
            eventType === 'refund.processed' ? 'completed' :
            eventType === 'refund.failed' ? 'failed' : 'processing';
          const isCancelled = String(order.status || '').toLowerCase() === 'cancelled';

          // Cancellation refunds are driven by lib/services/refundService.ts. A late "refund.created" must not turn
          // a refund it already completed back into "processing", and a failed refund of a cancelled order keeps its
          // payment status (the refund retry job re-issues it) instead of marking the cancelled order "paid".
          if (!(isCancelled && eventType === 'refund.created' && order.refundStatus === 'completed')) {
            await prisma.order.update({
              where: { id: order.id },
              data: {
                paymentStatus: eventType === 'refund.processed' ? 'refunded' :
                               eventType === 'refund.failed' ? (isCancelled ? order.paymentStatus : 'paid') : 'partial_refund',
                refundStatus: newRefundStatus,
                refundError: eventType === 'refund.failed' ? (refund?.error_description || 'Refund failed at Razorpay') : null,
              },
            });
          }

          // Update only the request this refund was issued for (tagged in notes at approval time).
          const requestId: string | undefined = refund?.notes?.refundRequestId || refund?.notes?.exchangeRequestId;
          const processed = eventType === 'refund.processed';
          const failed = eventType === 'refund.failed';

          if (requestId) {
            const reqRow = await prisma.returnRequest.findUnique({ where: { id: requestId }, select: { id: true, orderId: true } });
            if (reqRow && reqRow.orderId === order.id) {
              await prisma.returnRequest.updateMany({
                where: { id: requestId, status: 'refund_pending' },
                data: {
                  status: processed ? 'refunded' : failed ? 'refund_failed' : 'refund_pending',
                  refundReleasedAt: processed ? new Date() : undefined,
                },
              });
              await prisma.return.updateMany({
                where: { returnRequestId: requestId, refundStatus: { in: ['PROCESSING', 'PENDING'] } },
                data: {
                  refundStatus: processed ? 'COMPLETED' : failed ? 'FAILED' : 'PROCESSING',
                  status: processed ? 'REFUNDED' : undefined,
                },
              });
            }
            await prisma.return.updateMany({
              where: { id: requestId, orderId: order.id, refundStatus: 'PROCESSING' },
              data: {
                refundStatus: processed ? 'COMPLETED' : failed ? 'FAILED' : 'PROCESSING',
                status: processed ? 'REFUNDED' : undefined,
              },
            });
            await prisma.exchangeRequest.updateMany({
              where: { id: requestId, orderId: order.id, paymentStatus: 'refund_pending' },
              data: { paymentStatus: processed ? 'refunded_original' : failed ? 'refund_failed' : 'refund_pending' },
            });
            await prisma.exchange.updateMany({
              where: { exchangeRequestId: requestId, paymentStatus: 'refund_pending' },
              data: { paymentStatus: processed ? 'refunded' : failed ? 'refund_failed' : 'refund_pending' },
            });
          }

          // Settle the refund's Payment row (created as 'processing' at approval). Amount is matched
          // exactly in paise-precision so ₹499.50 refunds dedupe correctly.
          if ((processed || failed) && refund?.amount) {
            const refundAmountInRupees = Number(refund.amount) / 100;
            const inFlight = await prisma.payment.findFirst({
              where: { orderId: order.id, type: 'refund', status: 'processing', amount: refundAmountInRupees },
            });
            if (inFlight) {
              await prisma.payment.update({
                where: { id: inFlight.id },
                data: { status: processed ? 'completed' : 'failed' },
              });
            } else if (processed) {
              const alreadyRecorded = await prisma.payment.findFirst({
                where: { orderId: order.id, type: 'refund', status: 'completed', amount: refundAmountInRupees },
              });
              if (!alreadyRecorded) {
                await prisma.payment.create({
                  data: {
                    orderId: order.id,
                    customerId: order.customerId,
                    amount: refundAmountInRupees,
                    type: 'refund',
                    status: 'completed',
                    gateway: 'razorpay',
                  },
                });
              }
            }
          }

          paymentLog('info', 'webhook', { message: `Refund ${refund?.id} for Order ${order.id} is ${refundStatus}` });

          await prisma.webhookEvent.update({
            where: { id: webhookRecord.id },
            data: { orderId: order.id },
          });
        }
      }
    }

    // Mark event as processed
    await prisma.webhookEvent.update({
      where: { id: webhookRecord.id },
      data: { processed: true, processedAt: new Date() },
    });

    return NextResponse.json({ success: true });
  } catch (error: unknown) {
    const errMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('[Razorpay Webhook] Processing error:', error);
    return NextResponse.json({ error: errMessage }, { status: 500 });
  }
}
