import { normalizePath, TFile, TFolder, type App } from 'obsidian';
import { normalizeDoitId } from './frontmatter';
import type { VaultPort } from './vault';

/** Obsidian's read drops a leading byte order mark but its process, and the text it leaves in memory, do not, so the port never shows one: the engine sees one text for both. */
const withoutBom = (text: string): string => text.replace(/^\uFEFF/, '');

export class ObsidianVault implements VaultPort {
  constructor(private readonly app: App) {}

  private file(path: string): TFile {
    const f = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (!(f instanceof TFile)) throw new Error(`Not a file: ${path}`);
    return f;
  }

  folders(): string[] {
    return this.app.vault
      .getAllLoadedFiles()
      .filter((f): f is TFolder => f instanceof TFolder && !f.isRoot())
      .map((f) => f.path);
  }

  markdownFiles(): string[] {
    return this.app.vault.getMarkdownFiles().map((f) => f.path);
  }

  async read(path: string): Promise<string> {
    return withoutBom(await this.app.vault.read(this.file(path)));
  }

  async cachedRead(path: string): Promise<string> {
    return withoutBom(await this.app.vault.cachedRead(this.file(path)));
  }

  // process() reads and writes in one step, so a keystroke between the engine's read and this write is never overwritten.
  async writeIf(path: string, expected: string, text: string): Promise<boolean> {
    let ok = false;
    await this.app.vault.process(this.file(path), (current) => {
      ok = withoutBom(current) === expected;
      return ok ? text : current;
    });
    return ok;
  }

  async create(path: string, text: string): Promise<void> {
    await this.app.vault.create(normalizePath(path), text);
  }

  async createFolder(path: string): Promise<void> {
    if (this.exists(path)) return;
    await this.app.vault.createFolder(normalizePath(path));
  }

  async rename(from: string, to: string): Promise<void> {
    const f = this.app.vault.getAbstractFileByPath(normalizePath(from));
    if (!f) throw new Error(`Missing: ${from}`);
    await this.app.fileManager.renameFile(f, normalizePath(to));
  }

  async trash(path: string): Promise<boolean> {
    const f = this.app.vault.getAbstractFileByPath(normalizePath(path));
    // Older Obsidian versions resolve to nothing: only an explicit false is a failure.
    return !f || (await this.app.fileManager.trashFile(f)) !== false;
  }

  exists(path: string): boolean {
    return this.app.vault.getAbstractFileByPath(normalizePath(path)) !== null;
  }

  resolves(path: string): Promise<boolean> {
    return this.app.vault.adapter.exists(normalizePath(path));
  }

  resolveLink(linktext: string, sourcePath: string): string | null {
    return this.app.metadataCache.getFirstLinkpathDest(linktext, sourcePath)?.path ?? null;
  }

  linkText(targetPath: string, sourcePath: string): string {
    return this.app.metadataCache.fileToLinktext(this.file(targetPath), sourcePath, true);
  }

  doitIds(): Map<string, string> | null {
    const ids = new Map<string, string>();
    for (const f of this.app.vault.getMarkdownFiles()) {
      const cache = this.app.metadataCache.getFileCache(f);
      if (cache === null) return null; // not parsed yet: an id missing here may only be missing from the cache
      const id = normalizeDoitId(cache.frontmatter?.['doit-id']);
      if (id !== null) ids.set(f.path, id);
    }
    return ids;
  }
}
