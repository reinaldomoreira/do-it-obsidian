import { ApiError, OfflineError } from './api';
import { AuthError, RevokedError } from './auth';
import { t } from './i18n';

/** Raised when an action needs a session and there is none. */
export class NotSignedInError extends Error {}

/** The one place an error becomes text for the user: raw error messages are English and may carry server detail. */
export function errorText(e: unknown): string {
  if (e instanceof RevokedError) return t('errorSignInAgain');
  if (e instanceof NotSignedInError) return t('errorNotSignedIn');
  if (e instanceof OfflineError) return t('errorOffline');
  if (e instanceof ApiError) return t('errorServer', { status: String(e.status) });
  if (e instanceof AuthError) return t('errorSignInFailed');
  console.error('do-it', e);
  return t('errorUnexpected');
}
