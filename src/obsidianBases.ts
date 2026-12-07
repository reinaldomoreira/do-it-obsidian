import { normalizePath, type App } from 'obsidian';
import type { BaseStore } from './bases';

export class ObsidianBases implements BaseStore {
  private readonly dir: string;

  constructor(private readonly app: App, pluginDir: string) {
    this.dir = normalizePath(`${pluginDir}/bases`);
  }

  private path(id: string): string {
    return `${this.dir}/${id}.md`;
  }

  async get(id: string): Promise<string | null> {
    const adapter = this.app.vault.adapter;
    return (await adapter.exists(this.path(id))) ? adapter.read(this.path(id)) : null;
  }

  async set(id: string, text: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(this.dir))) await adapter.mkdir(this.dir);
    await adapter.write(this.path(id), text);
  }

  /** Every stored base: they belong to one account's notes. */
  async clear(): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (await adapter.exists(this.dir)) await adapter.rmdir(this.dir, true);
  }

  async remove(id: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    if (await adapter.exists(this.path(id))) await adapter.remove(this.path(id));
  }
}
