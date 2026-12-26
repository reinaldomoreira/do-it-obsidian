import type { OAuthMeta, Tokens } from './auth';
import { emptySelection, type Selection } from './selection';
import { emptySyncData, type SyncData } from './state';

export interface PendingSignIn { state: string; verifier: string; clientId: string; meta: OAuthMeta }

export interface PluginData {
  selection: Selection;
  /** This device's state, kept in its own storage (deviceState.ts) and never written to data.json; earlier versions kept it there. */
  sync: SyncData;
  pollMinutes: number;
  /** Left by versions before 0.1.8, whose fallback token store was this file; `claimSecretKey` takes them out. */
  tokens?: Tokens;
  /** Reused on the next sign-in so the server does not collect one registration per attempt. */
  clientId?: string;
  /** Kept on disk: a mobile OS often kills Obsidian while the browser shows the consent page. Single use, cleared on return. */
  pendingSignIn?: PendingSignIn;
  /** The account the selection belongs to. */
  userId?: string;
  /** Left by versions before 0.1.8: the key now lives in this device's local storage (see `claimSecretKey`). */
  secretKey?: string;
  /** Left by versions before 0.1.8: the vault identity `secretKey` was made for. */
  vaultId?: string;
}

export const POLL_MIN = 1;
export const POLL_MAX = 1440;
export const POLL_DEFAULT = 5;

/** A whole number of minutes in range, so `setInterval` never gets 0 or an overflowing delay. */
export const clampPoll = (n: number): number => Math.min(POLL_MAX, Math.max(POLL_MIN, Math.floor(n)));

export function withDefaults(saved: Partial<PluginData>): PluginData {
  return {
    ...saved,
    selection: saved.selection ?? emptySelection(),
    sync: saved.sync ?? emptySyncData(),
    pollMinutes: Number.isFinite(saved.pollMinutes) ? clampPoll(saved.pollMinutes!) : POLL_DEFAULT,
  };
}

/**
 * The account rule at sign-in. The device's state belongs to one account: another account's is dropped ([resetDevice]),
 * never applied. The selection is shared by every device of the vault and belongs to the first account that signed in: a
 * device signed in to another one does not sync ([otherAccount]) until the user starts over there (`useAccount`), so it
 * neither clears the selection behind another device's back nor syncs one account's folders into another.
 */
export function checkAccount(data: PluginData, deviceUserId: string | null, userId: string): { resetDevice: boolean; otherAccount: boolean } {
  data.userId ??= userId;
  return { resetDevice: deviceUserId !== null && deviceUserId !== userId, otherAccount: data.userId !== userId };
}

/** The user chose to sync this vault with [userId]: the other account's folder choices go, on every device. */
export function useAccount(data: PluginData, userId: string): void {
  data.selection = emptySelection();
  data.userId = userId;
}

export interface KeyClaim {
  key: string;
  /** Tokens data.json held for this device, to move into the token store. */
  tokens: Tokens | null;
  /** data.json changed and must be saved. */
  changed: boolean;
}

/**
 * This device's secret key for this vault. It names the vault's secret, since secret storage is shared by every vault of
 * the app and refresh tokens rotate. It is kept in the vault's local storage on this device ([localKey]), never in
 * data.json: data.json travels with the vault (Obsidian Sync, iCloud, a copied folder), and a second device or a copy
 * would take the same slot, or flip it at every switch. Without a local key, the data.json key is adopted only when it is
 * this vault's (its `vaultId`, or none: saved before vault ids existed), and then removed, so a copy made later cannot
 * take it again. data.json tokens are taken only when `vaultId` proves they are this device's: two devices must never
 * hold one refresh token, since using a spent one revokes the session. data.json keeps no tokens afterwards.
 */
export function claimSecretKey(data: PluginData, vaultId: string, localKey: unknown, newKey: () => string): KeyClaim {
  if (typeof localKey === 'string' && localKey !== '') return { key: localKey, tokens: null, changed: false };
  const mine = data.secretKey !== undefined && (data.vaultId === undefined || data.vaultId === vaultId);
  const key = mine ? data.secretKey! : newKey();
  const tokens = mine && data.vaultId === vaultId ? data.tokens ?? null : null;
  // Another device's key stays: one on an older version would make a new one, and sign in again, each time it is gone.
  const changed = mine || data.tokens !== undefined;
  if (mine) { delete data.secretKey; delete data.vaultId; }
  delete data.tokens;
  return { key, tokens, changed };
}
