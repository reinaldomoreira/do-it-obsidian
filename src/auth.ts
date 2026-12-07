// OAuth 2.1 client for the do-it Supabase server; mirrors tooling/agents/intake.mjs (discovery, dynamic registration,
// PKCE S256, rotating refresh tokens). Never log a token or a token endpoint's body: it can echo what it was sent.
import type { HttpPort } from './http';

export const REDIRECT_URI = 'obsidian://do-it-auth';
export const CLIENT_NAME = 'do-it for Obsidian';
// Refresh this long before expiry so a token cannot lapse between the check and the request.
const REFRESH_EARLY_MS = 60_000;

/** A refresh the server refused for good: the grant is gone, the user must sign in again. */
export class RevokedError extends Error {}
/** A token endpoint, discovery or registration answer that is not a success and not a revocation. */
export class AuthError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

export interface OAuthMeta {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  revocation_endpoint?: string;
}

/** The stored grant: the token pair plus what a refresh and a sign-out need. */
export interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_at: number; // epoch ms
  client_id: string;
  token_endpoint: string;
  revocation_endpoint?: string;
}

export interface TokenStore {
  load(): Promise<Tokens | null>;
  save(t: Tokens): Promise<void>;
  clear(): Promise<void>;
  readonly secure: boolean;
}

export interface PluginDataAccess { load(): Promise<Tokens | null>; save(t: Tokens | null): Promise<void> }

/** Fallback when the app has no secret storage: lives in the plugin's data.json (secure = false). */
export class PluginDataTokenStore implements TokenStore {
  readonly secure = false;
  constructor(private readonly data: PluginDataAccess) {}
  load() { return this.data.load(); }
  save(t: Tokens) { return this.data.save(t); }
  clear() { return this.data.save(null); }
}

const b64url = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const randomB64url = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export async function pkcePair(): Promise<{ verifier: string; challenge: string; state: string }> {
  const verifier = randomB64url(32);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(new Uint8Array(digest)), state: randomB64url(16) };
}

const ok = (status: number) => status >= 200 && status < 300;
const parse = (text: string): Record<string, unknown> => {
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
};

/** RFC 8414 metadata of the Supabase OAuth 2.1 server. */
export async function discover(http: HttpPort, supabaseUrl: string): Promise<OAuthMeta> {
  const res = await http({ url: `${supabaseUrl}/auth/v1/.well-known/oauth-authorization-server`, method: 'GET' });
  if (!ok(res.status)) throw new AuthError(`OAuth discovery answered HTTP ${res.status}`, res.status);
  const m = parse(res.text);
  const text = (k: string) => (typeof m[k] === 'string' ? m[k] : undefined);
  const authorization_endpoint = text('authorization_endpoint');
  const token_endpoint = text('token_endpoint');
  const registration_endpoint = text('registration_endpoint');
  if (!authorization_endpoint || !token_endpoint || !registration_endpoint || (m.revocation_endpoint !== undefined && !text('revocation_endpoint'))) {
    throw new AuthError('OAuth discovery returned incomplete metadata', res.status);
  }
  return { authorization_endpoint, token_endpoint, registration_endpoint, revocation_endpoint: text('revocation_endpoint') };
}

/** The server no longer knows the stored client id: the next sign-in must register again. */
export const isInvalidClient = (e: unknown): boolean => e instanceof AuthError && e.code === 'invalid_client';

/** Dynamic client registration (RFC 7591) of a public client; returns the client id. */
export async function register(http: HttpPort, meta: OAuthMeta): Promise<string> {
  const res = await http({
    url: meta.registration_endpoint,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: CLIENT_NAME,
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  if (!ok(res.status)) throw new AuthError(`OAuth client registration answered HTTP ${res.status}`, res.status);
  const id = parse(res.text).client_id;
  if (typeof id !== 'string') throw new AuthError('OAuth registration returned no client id', res.status);
  return id;
}

export const authorizeUrl = (meta: OAuthMeta, p: { clientId: string; challenge: string; state: string }) =>
  `${meta.authorization_endpoint}?${new URLSearchParams({
    response_type: 'code',
    client_id: p.clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    state: p.state,
    scope: 'openid email profile',
  })}`;

// Error codes only: a token endpoint's body can echo what it was sent.
const REVOKED = /^(invalid_grant|refresh_token_not_found|refresh_token_already_used|session_not_found|session_expired)$/;

type Grant = { access_token: string; refresh_token: string; expires_at: number };

async function tokenRequest(http: HttpPort, tokenEndpoint: string, params: Record<string, string>, now: () => number): Promise<Grant> {
  const res = await http({
    url: tokenEndpoint,
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  });
  const body = parse(res.text);
  if (!ok(res.status)) {
    const code = [body.error, body.error_code, body.code].find((c): c is string => typeof c === 'string') ?? '';
    if ((res.status === 400 || res.status === 401) && REVOKED.test(code)) throw new RevokedError(`the token endpoint refused the grant (${code})`);
    throw new AuthError(`OAuth token endpoint answered HTTP ${res.status}${code ? ` (${code})` : ''}`, res.status, code || undefined);
  }
  if (typeof body.access_token !== 'string' || typeof body.refresh_token !== 'string') {
    throw new AuthError('OAuth token endpoint returned no access or refresh token', res.status);
  }
  return { access_token: body.access_token, refresh_token: body.refresh_token, expires_at: now() + Number(body.expires_in ?? 3600) * 1000 };
}

export async function exchangeCode(
  http: HttpPort, meta: OAuthMeta, p: { clientId: string; code: string; verifier: string }, now: () => number = Date.now,
): Promise<Tokens> {
  const g = await tokenRequest(http, meta.token_endpoint, {
    grant_type: 'authorization_code', code: p.code, redirect_uri: REDIRECT_URI, client_id: p.clientId, code_verifier: p.verifier,
  }, now);
  return { ...g, client_id: p.clientId, token_endpoint: meta.token_endpoint, revocation_endpoint: meta.revocation_endpoint };
}

export const refresh = (http: HttpPort, tokenEndpoint: string, p: { clientId: string; refreshToken: string }, now: () => number = Date.now) =>
  tokenRequest(http, tokenEndpoint, { grant_type: 'refresh_token', refresh_token: p.refreshToken, client_id: p.clientId }, now);

/** Best effort (RFC 7009): a failure must not keep the user signed in locally. */
export async function revoke(http: HttpPort, meta: Pick<OAuthMeta, 'revocation_endpoint'>, p: { clientId: string; token: string }): Promise<void> {
  if (!meta.revocation_endpoint) return;
  try {
    await http({
      url: meta.revocation_endpoint,
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: p.token, token_type_hint: 'refresh_token', client_id: p.clientId }).toString(),
    });
  } catch { /* best effort */ }
}

export interface SessionDeps { http: HttpPort; store: TokenStore; now?: () => number }

export class Session {
  private inflight: Promise<string> | null = null;
  private disposed = false;
  private readonly now: () => number;

  constructor(private tokens: Tokens, private readonly deps: SessionDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The stored grant, or null when signed out. */
  static async load(deps: SessionDeps): Promise<Session | null> {
    const t = await deps.store.load();
    return t ? new Session(t, deps) : null;
  }

  async accessToken(): Promise<string> {
    if (this.tokens.expires_at - this.now() > REFRESH_EARLY_MS) return this.tokens.access_token;
    return this.forceRefresh();
  }

  /** One refresh at a time: refresh tokens rotate, so a second concurrent use would burn the grant. */
  forceRefresh(): Promise<string> {
    this.inflight ??= this.doRefresh().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /** After this the session never touches the store: a refresh still in flight must not bring a signed-out grant back or clear a newer session's. */
  dispose(): void {
    this.disposed = true;
  }

  private async doRefresh(): Promise<string> {
    let g: Grant;
    try {
      g = await refresh(this.deps.http, this.tokens.token_endpoint, { clientId: this.tokens.client_id, refreshToken: this.tokens.refresh_token }, this.now);
    } catch (e) {
      if (e instanceof RevokedError && !this.disposed) await this.deps.store.clear();
      throw e;
    }
    if (this.disposed) return g.access_token;
    this.tokens = { ...this.tokens, ...g };
    await this.deps.store.save(this.tokens);
    return this.tokens.access_token;
  }

  /** The JWT `sub` of the access token. */
  userId(): string {
    const part = this.tokens.access_token.split('.')[1] ?? '';
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    const sub = (JSON.parse(new TextDecoder().decode(Uint8Array.from(json, (c) => c.charCodeAt(0)))) as { sub?: unknown }).sub;
    if (typeof sub !== 'string') throw new AuthError('the access token has no subject', 0);
    return sub;
  }

  async signOut(): Promise<void> {
    this.dispose();
    await revoke(this.deps.http, { revocation_endpoint: this.tokens.revocation_endpoint }, { clientId: this.tokens.client_id, token: this.tokens.refresh_token });
    await this.deps.store.clear();
  }
}
