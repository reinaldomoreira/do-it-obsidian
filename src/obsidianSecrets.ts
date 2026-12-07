import type { App } from 'obsidian';
import { PluginDataTokenStore, type PluginDataAccess, type TokenStore, type Tokens } from './auth';

// `secretStorage` is newer than the minimum app version, so it is probed at runtime.
export interface SecretStorage { getSecret(id: string): string | null; setSecret(id: string, value: string): void }

export class SecretStorageTokenStore implements TokenStore {
  readonly secure = true;
  /** `id`: lowercase alphanumeric with dashes, the format obsidian.d.ts requires. */
  constructor(private readonly storage: SecretStorage, private readonly id: string) {}
  async load(): Promise<Tokens | null> {
    const raw = this.storage.getSecret(this.id);
    return raw ? (JSON.parse(raw) as Tokens) : null;
  }
  async save(t: Tokens): Promise<void> { this.storage.setSecret(this.id, JSON.stringify(t)); }
  async clear(): Promise<void> { this.storage.setSecret(this.id, ''); }
}

/** Secret storage when the app has it, else a field of the plugin's data.json (insecure: the settings tab warns). `secretKey` tells vaults apart. */
export function createTokenStore(app: App, data: PluginDataAccess, secretKey: string): TokenStore {
  const storage = (app as unknown as { secretStorage?: SecretStorage }).secretStorage;
  if (storage && typeof storage.getSecret === 'function' && typeof storage.setSecret === 'function') {
    return new SecretStorageTokenStore(storage, `do-it-oauth-${secretKey}`);
  }
  return new PluginDataTokenStore(data);
}

/** Tokens a pre-secret-storage app left in data.json move into the secure store, and leave the file. */
export async function moveLegacyTokens(store: TokenStore, data: PluginDataAccess): Promise<void> {
  if (!store.secure) return;
  const legacy = await data.load();
  if (!legacy) return;
  if (!(await store.load())) await store.save(legacy);
  await data.save(null);
}
