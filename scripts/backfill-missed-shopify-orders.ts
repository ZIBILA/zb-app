/**
 * One-time import of orders typed into Shopify admin that never reached the dashboard.
 * Sends no customer messages and starts no refunds. Lists only, unless --apply is given.
 *
 *   npx tsx scripts/backfill-missed-shopify-orders.ts --since=2026-11-23
 *   npx tsx scripts/backfill-missed-shopify-orders.ts --since=2026-11-23 --apply
 */
import { importMissedShopifyOrders } from '@/lib/services/shopifyOrderImport';

async function main() {
  const since = process.argv.find((a) => a.startsWith('--since='))?.slice(8) || '2026-11-23';
  const apply = process.argv.includes('--apply');
  const hours = (Date.now() - new Date(`${since}T00:00:00+05:30`).getTime()) / 3_600_000;
  if (!(hours > 0)) throw new Error(`Bad --since date: ${since}`);

  const r = await importMissedShopifyOrders({ hours, maxPages: 200, maxImports: 5000, dryRun: !apply, silent: true });
  console.log(`Scanned ${r.scanned} Shopify orders since ${since}; ${r.alreadyKnown} already in the dashboard.`);
  console.log(`${apply ? 'Imported' : 'Would import'} ${r.imported.length}: ${r.imported.join(', ') || '-'}`);
  if (r.failed.length) console.log('Failed:', r.failed);
  if (r.truncated) console.log('WARNING: page limit reached; use a later --since date.');
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
