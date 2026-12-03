import assert from 'node:assert/strict';
import { orderCarriesInternalNumber } from '../lib/shopify-admin';

// Exact tag match: ZB7270 must not match an order tagged for ZB72700.
const o = (tags: string, attrs: any[] = []) => ({ tags, note_attributes: attrs });
assert.equal(orderCarriesInternalNumber(o('WebStore, zb_uid:ZB72700, zb-order-ZB72700'), 'ZB72700'), true);
assert.equal(orderCarriesInternalNumber(o('WebStore, zb_uid:ZB72700'), 'ZB7270'), false);
assert.equal(orderCarriesInternalNumber(o('zb-order-ZB72700'), '#zb72700'), true);
assert.equal(orderCarriesInternalNumber(o('', [{ name: 'internal_order_number', value: 'ZB72700' }]), 'ZB72700'), true);
assert.equal(orderCarriesInternalNumber(o('Prepaid'), 'ZB72700'), false);
console.log('dedupe guard matching: 5 checks passed');
