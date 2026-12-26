import type { App } from 'obsidian';
import type { TokenStore, Tokens } from './auth';

// `secretStorage` is newer than the minimum app version, so it is probed at runtime.
export interface SecretStorage { getSecret(id: string): string | null; setSecret(id: string, value: string): void }

/** Obsidian's local storage for this vault on this device (`app.loadLocalStorage`): never synced, never in a copied vault folder. */
export interface LocalStore { load(key: string): unknown; save(key: string, value: string | null): void }

export const localStore = (app: App): LocalStore => ({
  load: (key) => app.loadLocalStorage(key) as unknown,
  save: (key, value) => app.saveLocalStorage(key, value),
});

/** A stored sign-in, or null when it is not one: the user can edit the entry in Obsidian's Keychain settings. */
function parseTokens(raw: unknown): Tokens | null {
  if (typeof raw !== 'string') return null;
  try {
    const t = JSON.parse(raw) as Partial<Tokens> | null;
    return typeof t?.access_token === 'string' && typeof t.refresh_token === 'string' ? (t as Tokens) : null;
  } catch { return null; }
}

export class SecretStorageTokenStore implements TokenStore {
  readonly secure = true;
  /** `id`: lowercase alphanumeric with dashes, the format obsidian.d.ts requires. */
  constructor(private readonly storage: SecretStorage, private readonly id: string) {}
  async load(): Promise<Tokens | null> {
    return parseTokens(this.storage.getSecret(this.id));
  }
  async save(t: Tokens): Promise<void> { this.storage.setSecret(this.id, JSON.stringify(t)); }
  async clear(): Promise<void> { this.storage.setSecret(this.id, ''); }
}

/** Without secret storage: not encrypted, but on this device only, so another device or a copied vault never holds the same refresh token. */
export class LocalTokenStore implements TokenStore {
  readonly secure = false;
  constructor(private readonly local: LocalStore, private readonly key = 'do-it-oauth') {}
  async load(): Promise<Tokens | null> {
    return parseTokens(this.local.load(this.key));
  }
  async save(t: Tokens): Promise<void> { this.local.save(this.key, JSON.stringify(t)); }
  async clear(): Promise<void> { this.local.save(this.key, null); }
}

/** Tokens kept in local storage while Obsidian had no secret storage move into it once Obsidian is updated, and leave local storage. */
export async function moveLocalTokens(store: TokenStore, local: LocalStore): Promise<void> {
  if (!store.secure) return;
  const left = new LocalTokenStore(local);
  const tokens = await left.load();
  if (!tokens) return;
  if (!(await store.load())) await store.save(tokens);
  await left.clear();
}

/** Secret storage when the app has it, else this device's local storage (insecure: the settings tab warns). `secretKey` tells vaults apart. */
export function createTokenStore(app: App, local: LocalStore, secretKey: string): TokenStore {
  const storage = (app as unknown as { secretStorage?: SecretStorage }).secretStorage;
  if (storage && typeof storage.getSecret === 'function' && typeof storage.setSecret === 'function') {
    return new SecretStorageTokenStore(storage, `do-it-oauth-${secretKey}`);
  }
  return new LocalTokenStore(local);
}
