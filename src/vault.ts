// The engine's only door to the vault. obsidianVault.ts implements it over Obsidian's API; tests fake it.
export interface VaultPort {
  folders(): string[];                       // every folder path, vault-relative, '/'-separated, no leading slash; root excluded
  markdownFiles(): string[];                 // every .md file path
  read(path: string): Promise<string>;
  /** Replaces the text of an existing file only if it still reads [expected]; false means it changed since (nothing is written). */
  writeIf(path: string, expected: string, text: string): Promise<boolean>;
  create(path: string, text: string): Promise<void>;  // new file; parent folders must exist (engine creates them)
  createFolder(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;    // file or folder (Obsidian: fileManager.renameFile, updates links)
  trash(path: string): Promise<void>;                 // fileManager.trashFile
  exists(path: string): boolean;
  /** Whether the file system finds [path]: on Windows and macOS a spelling that differs only by case does, on Linux it does not. */
  resolves(path: string): Promise<boolean>;
  resolveLink(linktext: string, sourcePath: string): string | null; // path of the file a [[linktext]] resolves to
  linkText(targetPath: string, sourcePath: string): string;         // what Obsidian would write inside [[...]]
  /** Vault-wide path → doit-id of every .md whose frontmatter has one (metadataCache); null while some .md has no cache entry yet. */
  doitIds(): Map<string, string> | null;
}
