import { NextResponse } from 'next/server';
import { revalidatePath, revalidateTag } from 'next/cache';
import prisma from '@/lib/db';

export const dynamic = 'force-dynamic';

const ENV_DOMAIN = process.env.NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN || process.env.SHOPIFY_STORE_DOMAIN || '8tiahf-bk.myshopify.com';
const ENV_TOKEN  = process.env.SHOPIFY_ADMIN_ACCESS_TOKEN || '';

/** Build a settings response from env vars (used when DB is unavailable) */
function envSettings() {
  return {
    id: 'env-fallback',
    dbStatus: 'mock_failure',
    dbError: 'Database connection failed. Ensure POSTGRES_PRISMA_URL or DATABASE_URL is set in environment variables and redeploy.',
    shopDomain: ENV_DOMAIN,
    accessToken: ENV_TOKEN,
    delhiveryApiKey: '',
    razorpayKeyId: '',
    razorpayKeySecret: '',
    shiprocketEmail: '',
    shiprocketToken: '',
    shiprocketNewEmail: '',
    shiprocketNewPassword: '',
    webhookSecret: '',
    whatsappPhoneId: '',
    whatsappToken: '',
    firebaseProjectId: '',
    firebaseClientEmail: '',
    firebasePrivateKey: '',
    sendgridApiKey: '',
    twilioAccountSid: '',
    twilioAuthToken: '',
    twilioPhoneNumber: '',
    codUpfrontAmount: 99,
    heroImage: '',
    heroVideo: '',
    heroVideoMobile: '',
    heroTitle: '',
    heroSubtitle: '',
    heroButtonText: 'Discover',
    latestCurationTitle: 'Latest curation',
    latestCurationSubtitle: 'Season Drop',
    archiveTitle: 'The Archive',
    archiveSubtitle: 'Organic Evolution',
    blueprintTitle: 'The blueprint of Zica Bella',
    blueprintSubtitle: 'Technique & Motion',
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
    pdpBackground: '',
    instagramUrl: '',
    appleUrl: '',
    spotifyUrl: '',
    youtubeUrl: '',
    showHeroText: false,
    showLatestCuration: true,
    showArchive: true,
    showBlueprint: true,
    featuredMedia: '',
    featuredMediaImage: '',
    featuredMediaMobile: '',
    featuredMediaImageMobile: '',
    collectionsMedia: '',
    collectionsMediaMobile: '',
    footerVideo: '',
    footerVideoMobile: '',
    mainMenuHandle: '',
    secondaryMenuHandle: '',
    showTreeText: true,
    showCommunity: true,
    communityTitle: 'Featured Looks',
    communitySubtitle: 'Community',
    spotlightTitle: 'AUTHENTIC STREETWEAR',
    spotlightSubtitle: 'Luxury Indian streetwear for modern men. Redefining bold everyday style.',
    spotlightCollection: 'tshirts',
    spotlightProducts: '',
    homepageCollection: '',
    homepageProducts: '',
    kineticMeshTitle: 'ARCHIVE EDITION',
    kineticMeshProducts: '',
    enabledCollectionsHeader: '[]',
    enabledCollectionsPage: '[]',
    enabledCollectionsMenu: '[]',
    feedExcludedCollections: '[]',
    flipbookConfig: '[]',
    flipbookImage: '',
    flipbookImageMobile: '',
    flipbookVideo: '',
    flipbookVideoMobile: '',
    flipbookTitle: 'Archival Vision',
    flipbookTag: 'Core Manifest',
    flipbookDesc: 'Engineered for those who move without compromise.',
    featuredMediaLink: '',
    collectionsMediaLink: '',
    flipbookLink: '',
    communityMinOrders: 1,
    communityAgeRestricted: true,
    communityWhatsAppEnabled: true,
    footerLogo3dUrl: 'https://cdn.shopify.com/3d/models/e024b09e83a75c03/Zicabella-silver-logo.glb',
    loginBgImage: '',
    loginBgVideo: '',
    loginBgImageMobile: '',
    loginBgVideoMobile: '',
    loginBgImageLight: '',
    loginBgImageDark: '',
    loginBgImageLightMobile: '',
    loginBgImageDarkMobile: '',
    shopAllLink: '/collections/all',
    collectionProductOrders: '{}',
  };
}

// GET: Fetch settings
export async function GET(req: Request) {
  try {
    const { getShopSettings } = await import('@/lib/db');
    const settings = await getShopSettings();
    const { getCodMaxOrderValue } = await import('@/lib/cod-limit');

    return NextResponse.json({
      dbStatus: 'connected',
      shopDomain: settings.domain || ENV_DOMAIN,
      accessToken: settings.accessToken || ENV_TOKEN,
      ...settings,
      codMaxOrderValue: await getCodMaxOrderValue(),
    });
  } catch (e: any) {
    console.error('[Settings API GET Error]:', e);
    return NextResponse.json({ ...envSettings(), dbError: e.message });
  }
}

// PATCH: Update settings
export async function PATCH(req: Request) {
  try {
    const body = await req.json();
    const { shopId, shopDomain: bodyDomain, ...updates } = body;

    const allowedKeys = [
      'domain', 'accessToken',
      'razorpayKeyId', 'razorpayKeySecret',
      'codUpfrontAmount',
      'shiprocketEmail', 'shiprocketPassword', 'shiprocketToken', 'webhookSecret',
      'shiprocketNewEmail', 'shiprocketNewPassword',
      'whatsappPhoneId', 'whatsappToken', 'firebaseProjectId', 'firebaseClientEmail',
      'firebasePrivateKey', 'sendgridApiKey', 'twilioAccountSid', 'twilioAuthToken', 'twilioPhoneNumber',
      'heroImage', 'heroVideo', 'heroVideoMobile', 'heroTitle', 'heroSubtitle', 'heroButtonText',
      'latestCurationTitle', 'latestCurationSubtitle', 'archiveTitle', 'archiveSubtitle',
      'blueprintTitle', 'blueprintSubtitle', 'showHeroText', 'showLatestCuration',
      'showArchive', 'showBlueprint', 'showProductVideo', 'showSizeChart',
      'showBrand', 'showShippingReturn', 'showCare', 'showSizeFit', 'showDetails',
      'pdpTrustBoxes', 'pdpInclTaxesText', 'pdpShowInclTaxes', 'pdpModelInfoDefault',
      'pdpBackground', 'instagramUrl', 'appleUrl', 'spotifyUrl', 'youtubeUrl',
      'featuredMedia', 'featuredMediaImage', 'featuredMediaMobile', 'featuredMediaImageMobile',
      'collectionsMedia', 'collectionsMediaMobile', 'kineticMeshProducts',
      'footerVideo', 'footerVideoMobile', 'mainMenuHandle', 'secondaryMenuHandle', 'showTreeText',
      'showCommunity', 'communityTitle', 'communitySubtitle', 'spotlightTitle',
      'spotlightSubtitle', 'spotlightCollection', 'spotlightProducts', 'kineticMeshTitle', 'enabledCollectionsHeader',
      'enabledCollectionsPage', 'enabledCollectionsMenu', 'feedExcludedCollections', 'flipbookConfig',
      'flipbookImage', 'flipbookImageMobile', 'flipbookVideo', 'flipbookVideoMobile', 'flipbookTitle', 'flipbookTag', 'flipbookDesc',
      'featuredMediaLink', 'collectionsMediaLink', 'flipbookLink',
      'communityMinOrders', 'communityAgeRestricted', 'communityWhatsAppEnabled',
      'showRingCarousel', 'ringCarouselTitle', 'ringCarouselItems',
      'homepageCollection', 'homepageProducts',
      'footerLogo3dUrl', 'claudeApiKey', 'claudeWebhookSecret', 'openaiApiKey', 'openaiWebhookSecret',
      'loginBgImage', 'loginBgVideo', 'loginBgImageMobile', 'loginBgVideoMobile',
      'loginBgImageLight', 'loginBgImageDark', 'loginBgImageLightMobile', 'loginBgImageDarkMobile',
      'shopAllLink', 'collectionProductOrders'
    ] as const;

    const booleanKeys = [
      'showHeroText', 'showLatestCuration', 'showArchive', 'showBlueprint',
      'showProductVideo', 'showSizeChart', 'showBrand', 'showShippingReturn',
      'showCare', 'showSizeFit', 'showDetails', 'showTreeText', 'showCommunity',
      'communityAgeRestricted', 'communityWhatsAppEnabled', 'showRingCarousel',
      'pdpShowInclTaxes'
    ];

    // Rate Card: max COD order value lives in checkout_settings (lib/cod-limit.ts), not on Shop.
    if (updates.codMaxOrderValue !== undefined && updates.codMaxOrderValue !== '') {
      const { setCodMaxOrderValue, normalizeCodMaxOrderValue } = await import('@/lib/cod-limit');
      if (normalizeCodMaxOrderValue(updates.codMaxOrderValue) === null) {
        return NextResponse.json({ error: 'Maximum COD order value must be a positive amount (INR).' }, { status: 400 });
      }
      await setCodMaxOrderValue(Number(updates.codMaxOrderValue), 'admin');
    }

    const data: any = {};
    for (const key of allowedKeys) {
      if (updates[key] !== undefined) {
        if (key === 'codUpfrontAmount') {
          const n = Number(updates[key]);
          if (!Number.isFinite(n) || n <= 0) {
            return NextResponse.json(
              { error: 'COD upfront amount must be a positive number (INR).' },
              { status: 400 }
            );
          }
          data[key] = Math.round(n * 100) / 100;
          continue;
        }
        data[key] = booleanKeys.includes(key as any)
          ? (updates[key] === true || updates[key] === 'true')
          : updates[key];
      }
    }

    if (bodyDomain && !data.domain) data.domain = bodyDomain;

    const { updateShopSettings, getPrimaryShop } = await import('@/lib/db');

    // A changed login must not keep using the previous login's cached token.
    if (data.shiprocketNewEmail !== undefined || data.shiprocketNewPassword !== undefined) {
      if (typeof data.shiprocketNewEmail === 'string') data.shiprocketNewEmail = data.shiprocketNewEmail.trim();
      const current = await getPrimaryShop({ shiprocketNewEmail: true, shiprocketNewPassword: true });
      const changed = (['shiprocketNewEmail', 'shiprocketNewPassword'] as const).some(
        (k) => data[k] !== undefined && data[k] !== (current?.[k] ?? '')
      );
      if (changed) data.shiprocketNewToken = null;
    }
    const updatedSettings = await updateShopSettings(data);

    try {
      const { refreshStorefront } = await import('@/lib/storefrontRefresh');
      refreshStorefront();
      revalidatePath('/');
      revalidatePath('/collections');
      revalidatePath('/collections/[handle]', 'page');
      revalidatePath('/products/[id]', 'page');
      revalidatePath('/policies/[handle]', 'page');
      revalidateTag('homepage');
      console.log(`[Settings API] Purged storefront caches successfully.`);
    } catch (revalidateErr: any) {
      console.warn(`[Settings API] Cache revalidation warning: ${revalidateErr.message}`);
    }

    console.log(`[Settings API] Saved settings successfully`);
    return NextResponse.json({ success: true, shopDomain: updatedSettings.domain || '8tiahf-bk.myshopify.com', settings: updatedSettings });
  } catch (e: any) {
    console.error('[Settings API PATCH Error]:', e);
    return NextResponse.json({ error: `Save failed: ${e.message}` }, { status: 500 });
  }
}
