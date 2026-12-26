import { isInvalidClient, type OAuthMeta, type Tokens } from './auth';
import type { PendingSignIn } from './pluginData';

export interface SignInData { pendingSignIn?: PendingSignIn; clientId?: string }
type SignInParams = Record<string, string | undefined>;
export interface SignInPorts {
  persist(): Promise<unknown>;
  exchange(pending: { meta: OAuthMeta; clientId: string; verifier: string }, code: string): Promise<Tokens>;
  /** Stores the tokens and opens the session on them. */
  start(tokens: Tokens): Promise<void>;
}
export type SignInOutcome = { kind: 'ignored' } | { kind: 'denied' } | { kind: 'signedIn' } | { kind: 'failed'; error: unknown };

/** The browser came back to `obsidian://do-it-auth`. A return that does not match the pending attempt is ignored: anyone can open that link. */
export async function completeSignIn(data: SignInData, params: SignInParams, ports: SignInPorts): Promise<SignInOutcome> {
  const pending = data.pendingSignIn;
  if (!pending || params.state !== pending.state) return { kind: 'ignored' };
  delete data.pendingSignIn;
  if (params.error) {
    // The server forgot this registration: the next attempt must register again.
    if (params.error === 'invalid_client') delete data.clientId;
    await ports.persist();
    return { kind: 'denied' };
  }
  await ports.persist();
  try {
    await ports.start(await ports.exchange(pending, params.code ?? ''));
    return { kind: 'signedIn' };
  } catch (e) {
    if (isInvalidClient(e)) {
      delete data.clientId;
      await ports.persist();
    }
    return { kind: 'failed', error: e };
  }
}
