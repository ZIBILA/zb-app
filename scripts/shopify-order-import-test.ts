import assert from 'node:assert/strict';
import { isOurOwnShopifyOrder } from '../lib/services/shopifyOrderImport';

// A WhatsApp order typed into Shopify admin is imported; anything our checkout created is not.
assert.equal(isOurOwnShopifyOrder({ tags: 'whatsapp, cod', note_attributes: [] }), false);
assert.equal(isOurOwnShopifyOrder({ tags: '', note_attributes: null }), false);
assert.equal(isOurOwnShopifyOrder({ tags: 'WebStore, zb_uid:ZB72700' }), true);
assert.equal(isOurOwnShopifyOrder({ tags: 'zb-order-ZB72700, Prepaid' }), true);
assert.equal(isOurOwnShopifyOrder({ tags: '', note_attributes: [{ name: 'internal_order_number', value: 'ZB1' }] }), true);
console.log('order import filter: 5 checks passed');
