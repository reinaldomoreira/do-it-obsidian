import { errorText } from './errors';
import type { SyncData } from './state';

// A run that started under a session since replaced (`sameSession` false) must not overwrite what the new session shows.

/** A run ended well: the settings tab stops showing the last error. */
export function recordSuccess(sync: Pick<SyncData, 'lastError'>, sameSession: boolean): void {
  if (sameSession) sync.lastError = null;
}

/** A run failed: `lastError` becomes the text the settings tab shows, which is returned. */
export function recordFailure(sync: Pick<SyncData, 'lastError'>, sameSession: boolean, error: unknown): string {
  // errorText also logs an unexpected error, so it runs even when the result is discarded.
  const text = errorText(error);
  if (sameSession) sync.lastError = text;
  return text;
}
