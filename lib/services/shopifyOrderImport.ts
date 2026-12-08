/**
 * Safety net for Shopify → dashboard order sync.
 *
 * Orders created by hand in Shopify admin (e.g. WhatsApp orders) reach the dashboard only through the
 * `orders/*` webhooks. Shopify deletes a webhook subscription after repeated failed deliveries (the
 * 23 Nov 2026 database stall did exactly that), and nothing noticed, so manual orders silently stopped
 * appearing. This job lists the recent Shopify orders straight from the API (uncached) and imports the
 * ones the dashboard does not have, through the same handler the webhook uses, so the result is identical.
 *
 * Never imports:
 *  - orders our own checkout / app created (zb_uid / zb-order tag or internal_order_number attribute):
 *    those are linked by lib/services/shopifyOrderSyncService.ts, and importing one here could create a
 *    second local copy in the window before the link is written;
 *  - orders younger than `minAgeMs`, which gives the webhook the first go;
 *  - Shopify test orders.
 * Imports are made as `orders/updated`, so a late import never triggers the customer confirmation messages.
 */
import prisma from '@/lib/db';
import { adminUrl, headers, getShopConfig } from '@/lib/shopify-admin';
import { handleShopifyOrderWebhook } from '@/lib/services/shopifyOrderWebhook';

export interface OrderImportResult {
  scanned: number;
  alreadyKnown: number;
  skippedOurs: number;
  imported: string[];
  failed: { name: string; error: string }[];
  /** More Shopify pages existed than maxPages allowed. */
  truncated?: boolean;
}

export function isOurOwnShopifyOrder(o: any): boolean {
  const tags = String(o?.tags || '').split(',').map((t) => t.trim().toLowerCase());
  if (tags.some((t) => t.startsWith('zb_uid:') || t.startsWith('zb-order-'))) return true;
  const attrs: any[] = Array.isArray(o?.note_attributes) ? o.note_attributes : [];
  return attrs.some((a) => a?.name === 'internal_order_number');
}

export async function importMissedShopifyOrders(
  opts: { hours?: number; minAgeMs?: number; maxImports?: number; maxPages?: number; dryRun?: boolean; silent?: boolean } = {}
): Promise<OrderImportResult> {
  const hours = opts.hours ?? 48;
  const minAgeMs = opts.minAgeMs ?? 10 * 60_000;
  const maxImports = opts.maxImports ?? 50;
  const result: OrderImportResult = { scanned: 0, alreadyKnown: 0, skippedOurs: 0, imported: [], failed: [] };

  const { domain } = await getShopConfig();
  const first = new URL(await adminUrl('orders.json'));
  first.searchParams.set('status', 'any');
  first.searchParams.set('limit', '250');
  first.searchParams.set('created_at_min', new Date(Date.now() - hours * 3_600_000).toISOString());
  let url: string | undefined = first.toString();

  const orders: any[] = [];
  for (let page = 0; url && page < (opts.maxPages ?? 4); page++) {
    const res: Response = await fetch(url, { method: 'GET', headers: await headers(), cache: 'no-store', signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`Shopify API ${res.status}: could not list recent orders`);
    const data = await res.json();
    orders.push(...(data?.orders || []));
    const link: string = res.headers.get('Link') || '';
    const m: RegExpMatchArray | null | undefined = link.split(',').find((l: string) => l.includes('rel="next"'))?.match(/<([^>]+)>/);
    url = m ? m[1] : undefined;
  }
  result.scanned = orders.length;
  result.truncated = Boolean(url);
  if (orders.length === 0) return result;

  const known = await prisma.order.findMany({
    where: { shopifyOrderId: { in: orders.map((o) => String(o.id)) } },
    select: { shopifyOrderId: true },
  });
  const knownIds = new Set(known.map((k: { shopifyOrderId: string | null }) => String(k.shopifyOrderId)));
  const cutoff = Date.now() - minAgeMs;

  // Oldest first so customers / numbering are created in order.
  for (const o of orders.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))) {
    if (knownIds.has(String(o.id))) { result.alreadyKnown++; continue; }
    if (o.test) continue;
    if (isOurOwnShopifyOrder(o)) { result.skippedOurs++; continue; }
    if (new Date(o.created_at).getTime() > cutoff) continue;
    if (result.imported.length >= maxImports) break;
    try {
      if (!opts.dryRun) await handleShopifyOrderWebhook(domain, o, 'orders/updated', { silent: opts.silent });
      result.imported.push(String(o.name || o.id));
    } catch (err: any) {
      result.failed.push({ name: String(o.name || o.id), error: String(err?.message || err).slice(0, 160) });
    }
  }
  return result;
}
