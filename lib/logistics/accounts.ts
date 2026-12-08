/**
 * Two Shiprocket accounts run side by side.
 *
 * "new" takes every new booking once its email + password are saved in Settings. "old" is the
 * original account, still needed to track / cancel / print for the shipments it booked.
 * Shipment.shiprocketAccount records the owner: 'new', or NULL for the old account.
 */
import { AsyncLocalStorage } from 'async_hooks';

export type ShiprocketAccount = 'old' | 'new';

const pinned = new AsyncLocalStorage<ShiprocketAccount>();

/** Every Shiprocket call made inside `fn` uses this account. */
export function runWithAccount<T>(account: ShiprocketAccount, fn: () => Promise<T>): Promise<T> {
  return pinned.run(account, fn);
}

export function pinnedAccount(): ShiprocketAccount | undefined {
  return pinned.getStore();
}

export function accountOfShipment(shipment?: { shiprocketAccount?: string | null } | null): ShiprocketAccount {
  return shipment?.shiprocketAccount === 'new' ? 'new' : 'old';
}

/** Value to store on Shipment.shiprocketAccount. */
export function accountColumn(account: ShiprocketAccount | undefined): string | null {
  return account === 'new' ? 'new' : null;
}
