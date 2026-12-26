// The engine's only door to the vault. obsidianVault.ts implements it over Obsidian's API; tests fake it.
export interface VaultPort {
  folders(): string[];                       // every folder path, vault-relative, '/'-separated, no leading slash; root excluded
  markdownFiles(): string[];                 // every .md file path
  read(path: string): Promise<string>;
  /** The text Obsidian keeps in memory, else the file's: fast enough for every file of every run. It can miss an edit made outside
   *  Obsidian a moment ago, so [writeIf] guards what is decided from it, and [read] is used before a file is trashed. */
  cachedRead(path: string): Promise<string>;
  /** Replaces the text of an existing file only if it still reads [expected]; false means it changed since (nothing is written). */
  writeIf(path: string, expected: string, text: string): Promise<boolean>;
  create(path: string, text: string): Promise<void>;  // new file; parent folders must exist (engine creates them)
  createFolder(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;    // file or folder (Obsidian: fileManager.renameFile, updates links)
  /** false means the file could not be moved to the trash and is still there (fileManager.trashFile). */
  trash(path: string): Promise<boolean>;
  exists(path: string): boolean;
  /** Whether the file system finds [path]: on Windows and macOS a spelling that differs only by case does, on Linux it does not. */
  resolves(path: string): Promise<boolean>;
  resolveLink(linktext: string, sourcePath: string): string | null; // path of the file a [[linktext]] resolves to
  linkText(targetPath: string, sourcePath: string): string;         // what Obsidian would write inside [[...]]
  /** Vault-wide path → doit-id of every .md whose frontmatter has one (metadataCache); null while some .md has no cache entry yet. */
  doitIds(): Map<string, string> | null;
}

/** A file operation the vault refused (a read-only or locked file, a full disk). [vanished]: the file is not there any more, as when the user moved it during the run. */
export class VaultError extends Error {
  constructor(readonly path: string, readonly vanished: boolean, cause: unknown) { super(cause instanceof Error ? cause.message : String(cause)); }
}

/** [vault] with every failure as a VaultError, so the engine can tell a file that fails from a request or a bug that does. */
export function guarded(vault: VaultPort): VaultPort {
  const guard = async <T>(path: string, op: () => Promise<T>, isNew = false): Promise<T> => {
    try { return await op(); } catch (e) { throw new VaultError(path, !isNew && !vault.exists(path), e); }
  };
  return {
    folders: () => vault.folders(),
    markdownFiles: () => vault.markdownFiles(),
    read: (p) => guard(p, () => vault.read(p)),
    cachedRead: (p) => guard(p, () => vault.cachedRead(p)),
    // A vault that wrote the text and then threw has written it: taken as refused, the text would be merged with itself later.
    writeIf: (p, expected, text) => guard(p, () => vault.writeIf(p, expected, text).catch(async (e: unknown) => {
      if ((await vault.read(p).catch(() => null)) !== text) throw e;
      return true;
    })),
    create: (p, text) => guard(p, () => vault.create(p, text), true),
    createFolder: (p) => guard(p, () => vault.createFolder(p), true),
    rename: (from, to) => guard(from, () => vault.rename(from, to)),
    trash: (p) => guard(p, () => vault.trash(p)),
    exists: (p) => vault.exists(p),
    resolves: (p) => vault.resolves(p),
    resolveLink: (linktext, source) => vault.resolveLink(linktext, source),
    linkText: (target, source) => vault.linkText(target, source),
    doitIds: () => vault.doitIds(),
  };
}
