import { normalizePath, type App } from 'obsidian';
import { isUuid } from './frontmatter';

/**
 * A base kept by 0.1.8 and before in `<plugin dir>/bases/<id>.md`, read once when this device takes the old state over.
 * The folder is left in place: a device still on an older version uses it.
 */
export function legacyBase(app: App, pluginDir: string): (id: string) => Promise<string | null> {
  const adapter = app.vault.adapter;
  return async (id) => {
    if (!isUuid(id)) return null; // data.json travels with the vault: its ids never name another path
    const path = normalizePath(`${pluginDir}/bases/${id}.md`);
    return (await adapter.exists(path)) ? adapter.read(path) : null;
  };
}
