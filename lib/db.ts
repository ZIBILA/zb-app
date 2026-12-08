import * as React from 'react';
// React's per-request cache() exists in the React build Next.js bundles; the npm `react`
// (18.3) the offline verify scripts run against does not export it. Fall back to the plain
// function there — inside Next the dedupe is unchanged.
const cache: <T extends (...args: any[]) => any>(fn: T) => T = (React as any).cache ?? ((fn: any) => fn);
import { PrismaClient } from '@prisma/client'
import { Pool } from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'

export function getPhoneLast10(phone?: string | null): string | null {
  if (!phone || typeof phone !== 'string') return null;
  const digits = phone.replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

function attachPhoneLast10(data: any) {
  if (!data || typeof data !== 'object') return;
  if (data.phone !== undefined) {
    data.phoneLast10 = getPhoneLast10(data.phone);
  }
  if (data.customerPhone !== undefined) {
    data.phoneLast10 = getPhoneLast10(data.customerPhone);
  }
}

// Mock Prisma client for when database is unavailable
const createMockPrismaClient = (reason: string) => {
  console.warn(`[DB] Using mock Prisma client. Reason: ${reason}`);
  const handler: any = {
    get: function(target: any, prop: any) {
      if (prop === '_isMock') return true;
      if (prop === '_mockReason') return reason;
      if (prop === 'then') return undefined;
      if (typeof prop === 'string' && prop.startsWith('$')) {
        return () => Promise.resolve([]);
      }
      const mockReturn = (targetProp: string) => {
        if (targetProp === 'count') return 0;
        if (targetProp === 'findMany' || targetProp === 'groupBy') return [];
        if (targetProp === 'aggregate') return { _count: 0, _sum: {}, _avg: {}, _min: {}, _max: {} };
        return { 
          id: 'mock_id', 
          shopifyId: 'mock_shopify_id', 
          handle: 'mock_handle', 
          domain: 'mock.myshopify.com',
          title: 'Mock Item',
          orders: []
        };
      };
      return new Proxy(
        function(...args: any[]) {
          return Promise.resolve(mockReturn(String(prop)));
        },
        handler
      );
    }
  };
  return new Proxy({}, handler) as unknown as PrismaClient;
};

const prismaClientSingleton = () => {
  // URL resolution priority:
  // 1. SUPABASE_DATABASE_URL (explicitly set for Supabase pooler)
  // 2. POSTGRES_PRISMA_URL (Vercel-style, typically transaction pooler)
  // 3. POSTGRES_URL (Vercel-style)
  // 4. DATABASE_URL (fallback)
  
  const supabaseUrl = process.env.SUPABASE_DATABASE_URL;
  if (supabaseUrl) {
    process.env.DATABASE_URL = supabaseUrl;
    // Clear other cloud platform overrides to force connecting to Supabase
    delete process.env.POSTGRES_PRISMA_URL;
    delete process.env.POSTGRES_URL;
  }
  const dbUrl = process.env.DATABASE_URL || '';
  const isSqlite = dbUrl.startsWith('file:');

  let pgUrl =
    supabaseUrl ||
    process.env.POSTGRES_PRISMA_URL ||
    process.env.POSTGRES_URL ||
    (dbUrl && !isSqlite ? dbUrl : '');

  const isValidPgUrl = pgUrl && !pgUrl.includes('(not available)') && !pgUrl.includes('placeholder') && pgUrl !== '';

  if (isValidPgUrl && !isSqlite) {
    // Sanitize connection string SSL mode for Supabase / PostgreSQL pooled connection.
    // node-postgres pg-connection-string converts sslmode=require into rejectUnauthorized: true,
    // overriding Pool ssl option and causing TLS self-signed cert chain error.
    if (pgUrl.includes('sslmode=require') || pgUrl.includes('sslmode=verify-ca') || pgUrl.includes('sslmode=verify-full')) {
      pgUrl = pgUrl.replace(/sslmode=(require|verify-ca|verify-full)/g, 'sslmode=no-verify');
    } else if (!pgUrl.includes('sslmode=')) {
      pgUrl += (pgUrl.includes('?') ? '&' : '?') + 'sslmode=no-verify';
    }
    process.env.DATABASE_URL = pgUrl;
    if (process.env.SUPABASE_DATABASE_URL) {
      process.env.SUPABASE_DATABASE_URL = pgUrl;
    }
  }

  const isBuild = process.env.NEXT_PHASE === 'phase-production-build';
  if (isBuild) {
    return createMockPrismaClient('build');
  }

  if (!pgUrl || pgUrl.includes('placeholder') || pgUrl === '' || pgUrl.includes('(not available)')) {
    console.error('[DB] No database URL found. Set DATABASE_URL.');
    if (process.env.ALLOW_DB_MOCK === 'true') {
      return createMockPrismaClient('no_db_url');
    }
    throw new Error('[DB] Critical database configuration error: SUPABASE_DATABASE_URL / DATABASE_URL is missing or invalid!');
  }

  try {
    // Connection Pool Configuration:
    // Sized for Supabase pooler — keep modest so concurrent dashboard polls don't starve.
    const poolMax = process.env.PG_POOL_MAX ? parseInt(process.env.PG_POOL_MAX) : 8;

    // Apply statement_timeout via connection options (not pool.on('connect') SET).
    // A fire-and-forget SET raced with Prisma's first query on the same client and
    // triggered: "Calling client.query() when the client is already executing a query".
    // Poolers (Supabase Supavisor, PgBouncer) reject the `options` startup parameter with
    // FATAL 08P01 "unsupported startup parameter in options" — every query fails. Behind a
    // pooler, set the timeout on the DB role instead: ALTER ROLE <user> SET statement_timeout = '12s';
    const isPooledUrl = (url: string): boolean => {
      try {
        const parsed = new URL(url);
        return (
          parsed.hostname.includes('pooler.supabase.com') ||
          parsed.port === '6543' ||
          parsed.searchParams.get('pgbouncer') === 'true'
        );
      } catch {
        return false;
      }
    };

    const withStatementTimeout = (url: string): string => {
      if (/statement_timeout/i.test(url) || isPooledUrl(url)) return url;
      const setting = '-c statement_timeout=12000';
      // Prefer %20 over URLSearchParams'+' so libpq option parsing stays reliable.
      const sep = url.includes('?') ? '&' : '?';
      if (/[?&]options=/.test(url)) {
        return url.replace(/([?&]options=)([^&]*)/, (_m, prefix: string, value: string) => {
          const decoded = decodeURIComponent(value.replace(/\+/g, ' '));
          return `${prefix}${encodeURIComponent(`${decoded} ${setting}`.trim())}`;
        });
      }
      return `${url}${sep}options=${encodeURIComponent(setting)}`;
    };

    const pool = new Pool({
      connectionString: withStatementTimeout(pgUrl),
      ssl: { 
        rejectUnauthorized: false 
      },
      max: poolMax,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 8_000,
      allowExitOnIdle: true,
    });

    pool.on('error', (err) => {
      const msg = String(err?.message || '');
      if (msg.includes('ECIRCUITBREAKER')) {
        console.error('[DB] Pool: ECIRCUITBREAKER — Supabase has temporarily blocked connections. Will auto-recover when breaker resets.');
      } else {
        console.error('[DB] Unexpected error on idle client:', msg);
      }
    });

    const adapter = new PrismaPg(pool as any);

    const client = new PrismaClient({
      adapter,
      log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
    });

    const extendedClient = client.$extends({
      query: {
        $allModels: {
          async create({ model, args, query }) {
            if (['Customer', 'WebStoreCustomer', 'WebStoreOrder', 'Address', 'Cart'].includes(model)) {
              attachPhoneLast10(args.data);
            }
            return query(args);
          },
          async update({ model, args, query }) {
            if (['Customer', 'WebStoreCustomer', 'WebStoreOrder', 'Address', 'Cart'].includes(model)) {
              attachPhoneLast10(args.data);
            }
            return query(args);
          },
          async upsert({ model, args, query }) {
            if (['Customer', 'WebStoreCustomer', 'WebStoreOrder', 'Address', 'Cart'].includes(model)) {
              if (args.create) attachPhoneLast10(args.create);
              if (args.update) attachPhoneLast10(args.update);
            }
            return query(args);
          },
          async createMany({ model, args, query }) {
            if (['Customer', 'WebStoreCustomer', 'WebStoreOrder', 'Address', 'Cart'].includes(model)) {
              if (Array.isArray(args.data)) {
                args.data.forEach(attachPhoneLast10);
              } else {
                attachPhoneLast10(args.data);
              }
            }
            return query(args);
          },
          async updateMany({ model, args, query }) {
            if (['Customer', 'WebStoreCustomer', 'WebStoreOrder', 'Address', 'Cart'].includes(model)) {
              attachPhoneLast10(args.data);
            }
            return query(args);
          }
        },
        customer: {
          async create({ args, query }) {
            const customer = await query(args);
            try {
              if (customer) {
                import('./services/eventTracker').then(({ eventTracker }) => {
                  eventTracker.track({
                    eventName: 'Lead Created',
                    customerId: customer.id,
                    customerPhone: customer.phone,
                    eventSource: 'web',
                    metadata: { source: 'db_hook_signup' }
                  });
                  eventTracker.track({
                    eventName: 'User Registered',
                    customerId: customer.id,
                    customerPhone: customer.phone,
                    eventSource: 'web',
                    metadata: { source: 'db_hook_signup' }
                  });
                }).catch(() => {});
              }
            } catch (err) {
              console.error('[DB Middleware Error]:', err);
            }
            return customer;
          }
        },
        appLogin: {
          async create({ args, query }) {
            const appLogin = await query(args);
            try {
              if (appLogin && (appLogin.status === 'SUCCESS' || appLogin.status === 'ACCOUNT_CREATED')) {
                import('./services/eventTracker').then(async ({ eventTracker }) => {
                  const cleanPhone = appLogin.phone ? appLogin.phone.replace(/\D/g, "") : "";
                  const last10 = cleanPhone.slice(-10);
                  let customerId = null;
                  if (last10.length === 10) {
                    const customer = await client.customer.findFirst({
                      where: { phoneLast10: last10 }
                    });
                    customerId = customer?.id || null;
                  }
                  eventTracker.track({
                    eventName: 'User Login',
                    customerId,
                    customerPhone: appLogin.phone,
                    eventSource: 'web',
                    metadata: { userAgent: appLogin.userAgent, status: appLogin.status }
                  });
                }).catch(() => {});
              }
            } catch (err) {
              console.error('[DB Middleware Error]:', err);
            }
            return appLogin;
          }
        }
      }
    });

    // IMPORTANT: The analytics page must never exceed pool capacity.
    // Do NOT raise poolMax above Supavisor's connection limit.
    return extendedClient as any;
  } catch (error: any) {
    console.error('[DB] Critical Prisma initialization error:', error.message);
    if (process.env.ALLOW_DB_MOCK === 'true') {
      return createMockPrismaClient(`init_error: ${error.message}`);
    }
    throw new Error(`[DB] Critical Prisma initialization error: ${error.message}`);
  }
};

declare const globalThis: {
  __prisma_fresh_v3: ReturnType<typeof prismaClientSingleton>;
} & typeof global;

const prisma = globalThis.__prisma_fresh_v3 ?? prismaClientSingleton();

// Cache the Prisma client instance globally in all environments to prevent connection leaks
globalThis.__prisma_fresh_v3 = prisma;

export default prisma;

export const DEFAULT_SHOP_SETTINGS = {
  id: 'env-fallback',
  domain: process.env.NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN || process.env.SHOPIFY_STORE_DOMAIN || '8tiahf-bk.myshopify.com',
  accessToken: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN || '',
  heroTitle: "Redefine The Standard",
  heroSubtitle: "Atmospheric luxury streetwear",
  heroButtonText: "Discover",
  latestCurationTitle: "Latest curation",
  latestCurationSubtitle: "Season Drop",
  archiveTitle: "The Archive",
  archiveSubtitle: "Organic Evolution",
  blueprintTitle: "The blueprint of Zica Bella",
  blueprintSubtitle: "Technique & Motion",
  showHeroText: true,
  showLatestCuration: true,
  showArchive: true,
  showBlueprint: true,
  showCommunity: true,
  communityTitle: "Featured Looks",
  communitySubtitle: "Community",
  spotlightTitle: "AUTHENTIC STREETWEAR",
  spotlightSubtitle: "Luxury Indian streetwear for modern men. Redefining bold everyday style.",
  spotlightCollection: "tshirts",
  shopAllLink: "/collections/all",
  footerLogo3dUrl: "https://cdn.shopify.com/3d/models/e024b09e83a75c03/Zicabella-silver-logo.glb",
  showProductVideo: true,
  showSizeChart: true,
  showBrand: true,
  showShippingReturn: true,
  showCare: true,
  showSizeFit: true,
  showDetails: true,
  pdpTrustBoxes: '[{"id":"cod","icon":"cash-outline","title":"COD available","subtitle":"₹99 now, rest on delivery","variant":"default"},{"id":"prepaid","icon":"pricetag-outline","title":"10% off on prepaid","subtitle":"+ 10% cashback as store credit","variant":"highlight"},{"id":"delivery","icon":"truck-outline","title":"Delivery in 3–7 days","subtitle":"Dispatched in 24–48 hrs","variant":"default"},{"id":"returns","icon":"refresh-outline","title":"15-day easy return/exchange","subtitle":"No questions asked","variant":"default"}]',
  pdpInclTaxesText: 'Incl. taxes',
  pdpShowInclTaxes: true,
  pdpModelInfoDefault: "Model is 6'0\", wearing size 32 · Oversized fit, true to waist",
  showTreeText: true,
  communityMinOrders: 1,
  communityAgeRestricted: true,
  communityWhatsAppEnabled: true,
  showRingCarousel: true,
  ringCarouselTitle: "RING COLLECTION",
  flipbookTitle: "Archival Vision",
  flipbookTag: "Core Manifest",
  flipbookDesc: "Engineered for those who move without compromise.",
  codUpfrontAmount: 99,
};

import * as fs from 'fs';
import * as path from 'path';

const SETTINGS_FILE_PATH = path.resolve(process.cwd(), 'data/store-settings.json');

export function getPersistentSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE_PATH)) {
      const fileData = fs.readFileSync(SETTINGS_FILE_PATH, 'utf-8');
      const parsed = JSON.parse(fileData);
      if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
        return { ...DEFAULT_SHOP_SETTINGS, ...parsed };
      }
    }
  } catch (e: any) {
    console.warn('[DB] Failed to read store-settings.json:', e.message);
  }
  return DEFAULT_SHOP_SETTINGS;
}

export function savePersistentSettings(updatedData: Record<string, any>) {
  try {
    const current = getPersistentSettings();
    const merged = { ...current, ...updatedData };
    delete merged.accessToken;
    // This file is committed to git: keep the new account's credentials out of it.
    delete merged.shiprocketNewEmail;
    delete merged.shiprocketNewPassword;
    delete merged.shiprocketNewToken;
    const dataDir = path.dirname(SETTINGS_FILE_PATH);
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    fs.writeFileSync(SETTINGS_FILE_PATH, JSON.stringify(merged, null, 2), 'utf-8');
    console.log('[DB] Successfully persisted shop settings to store-settings.json');
    return merged;
  } catch (e: any) {
    console.error('[DB] Failed to save store-settings.json:', e.message);
    return updatedData;
  }
}

/** Make Prisma field values safe to pass Server → Client Components (no Decimal/Date). */
function serializeShopField(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'object' && value !== null) {
    const v = value as {
      toNumber?: () => number;
      constructor?: { name?: string };
      d?: unknown;
      e?: unknown;
      s?: unknown;
    };
    // Prisma.Decimal / Decimal.js
    if (typeof v.toNumber === 'function') {
      const n = v.toNumber();
      return Number.isFinite(n) ? n : Number(String(value));
    }
    if (
      v.constructor?.name === 'Decimal' ||
      (typeof v.e === 'number' && typeof v.s === 'number' && Array.isArray(v.d))
    ) {
      const n = Number(String(value));
      return Number.isFinite(n) ? n : 0;
    }
  }
  if (value instanceof Date) return value.toISOString();
  return value;
}

// Last settings read successfully from the DB (per server process). Served when the DB is
// unreachable so an outage doesn't regress the storefront to the stale committed JSON file
// (old hero video, default homepage products).
let lastGoodShopSettings: Record<string, any> | null = null;
const lastGoodStoreSettings = new Map<string, any>();

/**
 * The Shop row the storefront CMS reads and writes. Order of preference:
 *  1. the row for LEGACY_SHOP_DOMAIN — what getShopSettings() has always read for the homepage, so deploying
 *     this never moves the homepage to a different row;
 *  2. the row of the configured store (SHOPIFY_STORE_DOMAIN, resolved like lib/shopify-client.ts);
 *  3. the oldest row.
 *
 * A bare `shop.findFirst()` has no defined order, so with more than one Shop row it can return a different row
 * after every UPDATE — the homepage list and the Products & Order CMS then read and write different rows and
 * saved changes appear to revert. Everything that reads or writes storefront merchandising must go through this.
 */
const LEGACY_SHOP_DOMAIN = '8tiahf-bk.myshopify.com';

export async function getPrimaryShop(select?: Record<string, boolean>): Promise<any> {
  const args: any = select ? { select } : {};
  const configured = process.env.SHOPIFY_STORE_DOMAIN || process.env.NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN;
  return (
    (await prisma.shop.findUnique({ where: { domain: LEGACY_SHOP_DOMAIN }, ...args })) ??
    (configured ? await prisma.shop.findUnique({ where: { domain: configured }, ...args }) : null) ??
    (await prisma.shop.findFirst({ ...args, orderBy: { installedAt: 'asc' } }))
  );
}

export const getShopSettings = cache(async function getShopSettings() {
  try {
    const isMock = (prisma as any)._isMock;
    if (isMock) {
      return getPersistentSettings();
    }
    const shop = await getPrimaryShop();
    if (shop) {
      const persistent = getPersistentSettings();
      const cleanShop: Record<string, any> = {};
      for (const [k, v] of Object.entries(shop)) {
        if (v !== null && v !== undefined) {
          cleanShop[k] = serializeShopField(v);
        }
      }
      lastGoodShopSettings = { ...DEFAULT_SHOP_SETTINGS, ...persistent, ...cleanShop };
      return lastGoodShopSettings;
    }
    return getPersistentSettings();
  } catch (error: any) {
    if (lastGoodShopSettings) {
      console.error('[DB] getShopSettings query failed, serving last good settings:', error.message);
      return lastGoodShopSettings;
    }
    console.error('[DB] getShopSettings query failed, using persistent fallback:', error.message);
    return getPersistentSettings();
  }
})

export async function updateShopSettings(updates: Record<string, any>) {
  // Always update persistent JSON file to prevent desync during DB timeouts/redeployments
  const updatedPersistent = savePersistentSettings(updates);

  try {
    const isMock = (prisma as any)._isMock;
    if (isMock) {
      console.warn('[DB] Prisma is in mock mode; saved updates to persistent store-settings.json.');
      return updatedPersistent;
    }

    let shop = await getPrimaryShop();

    if (!shop) {
      shop = await prisma.shop.create({
        data: {
          domain: '8tiahf-bk.myshopify.com',
          accessToken: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN || 'shpat_required',
          ...updates
        }
      });
    } else {
      shop = await prisma.shop.update({
        where: { id: shop.id },
        data: updates
      });
    }

    // Sync other shop records if multiple exist
    try {
      const syncData = { ...updates };
      delete syncData.domain;
      delete syncData.accessToken;
      await prisma.shop.updateMany({
        where: { id: { not: shop.id } },
        data: syncData
      });
    } catch {}

    const cleanShop: Record<string, any> = {};
    for (const [k, v] of Object.entries(shop)) {
      if (v !== null && v !== undefined) {
        cleanShop[k] = v;
      }
    }

    return { ...DEFAULT_SHOP_SETTINGS, ...updatedPersistent, ...cleanShop };
  } catch (error: any) {
    console.error('[DB] updateShopSettings DB update failed, falling back to persistent file:', error.message);
    return updatedPersistent;
  }
}

export const getStoreSettings = cache(async function getStoreSettings(pageKey: string) {
  try {
    const settings = await prisma.storeSettings.findUnique({ where: { pageKey } });
    if (settings) lastGoodStoreSettings.set(pageKey, settings);
    return settings;
  } catch (error: any) {
    console.error(`[DB] getStoreSettings direct query failed for ${pageKey}:`, error.message);
    return lastGoodStoreSettings.get(pageKey) ?? null;
  }
})





