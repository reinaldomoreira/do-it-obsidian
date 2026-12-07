import type { OAuthMeta, Tokens } from './auth';
import { emptySelection, type Selection } from './selection';
import { emptySyncData, type SyncData } from './state';

export interface PendingSignIn { state: string; verifier: string; clientId: string; meta: OAuthMeta }

export interface PluginData {
  selection: Selection;
  sync: SyncData;
  pollMinutes: number;
  /** Only used by the insecure plugin-data token store. */
  tokens?: Tokens;
  /** Reused on the next sign-in so the server does not collect one registration per attempt. */
  clientId?: string;
  /** Kept on disk: a mobile OS often kills Obsidian while the browser shows the consent page. Single use, cleared on return. */
  pendingSignIn?: PendingSignIn;
  /** The account the selection and sync state belong to. */
  userId?: string;
  /** Names this vault's secret: secret storage is shared by every vault of the app, and refresh tokens rotate. */
  secretKey?: string;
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

/** Records the signed-in account. A different account starts from scratch: the old cursor, note map and selection are not its own. Returns whether it reset. */
export function adoptUser(data: PluginData, userId: string): boolean {
  const switched = data.userId !== undefined && data.userId !== userId;
  if (switched) {
    data.selection = emptySelection();
    data.sync = emptySyncData();
  }
  data.userId = userId;
  return switched;
}
