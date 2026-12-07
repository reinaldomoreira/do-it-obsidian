import { ApiError, type Cursor, type DoitApi, type RemoteNote, type RemoteNotebook, type Role } from './api';
import type { BaseStore } from './bases';
import { diff3Merge } from './diff3';
import { sanitizeFileName, uniqueName } from './fileNames';
import { readDoitId, stripDoitId, withDoitId } from './frontmatter';
import { noteConflictId, noteReidId, noteTaskId, uuidv7 } from './ids';
import { codePoints, NAME_MAX, NOTE_CONTENT_MAX, NOTE_TITLE_MAX, NOTEBOOK_MAX_DEPTH } from './limits';
import { type LinkContext, idsIn, toDoit, toVault } from './links';
import { maxKey, orderKeyAfter } from './orderKey';
import { basename, byDepthThenName, dirname, isDerivedName, isUnder, join, lower, rebase, stem } from './paths';
import type { Key } from './i18n';
import { liveChildren, liveIds, visibleParent } from './roots';
import { coversFolder, renameFolder, type Selection } from './selection';
import { renameFolderInState, type NoteState, type SyncData } from './state';
import { depthOf, heightOf, planSelection, type Plan, type TreeNode } from './tree';
import type { VaultPort } from './vault';

export interface Notice { key: Key; params?: Record<string, string> }
export interface SyncDeps {
  api: DoitApi; vault: VaultPort; bases: BaseStore; selection: Selection; data: SyncData;
  /** The plugin's current selection, which replaces [selection] when the user applies one mid-run: the run's own folder rebases must reach it too. */
  liveSelection?: () => Selection;
  now: () => Date; random: (n: number) => Uint8Array; notify: (n: Notice) => void;
  /** Saves the sync data now; called before a notebook insert so a crash cannot forget the id it used. */
  persist?: () => Promise<void>;
}
export interface SyncReport { pulled: number; pushed: number; conflicts: number }

const PAGE = 500;
// A row can commit after a poll with an earlier updated_at than the cursor; re-reading the last two minutes
// catches it, and rows whose version we already hold are dropped, so the overlap costs reads only.
const OVERLAP_MS = 120_000;
// Safari and older WebKit reject fractions longer than milliseconds (the server sends microseconds).
const parseMs = (ts: string): number => Date.parse(ts.replace(/\.(\d+)/, (_, f: string) => `.${f.slice(0, 3).padEnd(3, '0')}`));
const NIL_ID = '00000000-0000-0000-0000-000000000000';
// A run that would soft-delete more than half of a notebook's notes (and more than this many) reads as a lagging or
// incomplete vault, not as the user's intent.
const MASS_DELETE_MIN = 5;

type Srv = Pick<RemoteNote, 'title' | 'content' | 'notebook_id' | 'version' | 'updated_at'>;
type NotePatch = Parameters<DoitApi['patchNote']>[2];

export const roleOf = (nb: RemoteNotebook, me: string, memberships: { notebook_id: string; role: Role }[]): Role =>
  nb.owner_id === me ? 'owner' : memberships.find((m) => m.notebook_id === nb.id)?.role ?? 'viewer';

const cap = (s: string, n: number) => Array.from(s).slice(0, n).join('');

/** The server no longer shows the row (purged or hidden): stop tracking it, never retry. */
const markMissing = (S: NoteState): void => { S.trashed = true; S.missing = true; };

/** What every stage of a run shares. */
interface Ctx {
  deps: SyncDeps;
  report: SyncReport;
  me: string;
  writable: boolean;
  notebooks: RemoteNotebook[];
  memberships: { notebook_id: string; role: Role }[];
  byId: Map<string, RemoteNotebook>;
  /** Re-planned once the folder pass has applied renames and moves. */
  plan: Plan;
  tree: TreeNode[];
  treeIds: Set<string>;
  rnd: () => number;
  newId: () => string;
  tell: (key: Key, params?: Record<string, string>) => void;
  canWrite: (nbId: string) => boolean;
  denied: (path: string) => void;
  nbFolder: (id: string) => string;
  /** Creates the missing folders and answers the path as the vault spells it (an existing folder may differ only by case). */
  ensureFolder: (folder: string) => Promise<string>;
  /** Case-insensitive view of every path in use, since Windows and macOS file systems ignore case but the vault index does not. */
  taken: (path: string) => boolean;
  reserve: (path: string) => void;
  release: (path: string) => void;
  refreshUsed: () => void;
}

interface Remote {
  remote: Map<string, RemoteNote>;
  ingest: (rows: RemoteNote[], all?: boolean) => void;
  last: Cursor | null;
  taskTitles: Record<string, string>;
  linkedTitles: Map<string, string>;
}

interface Folders { folderNb: Map<string, string>; freshNotebooks: Set<string> }

interface Scan {
  texts: Map<string, string>;
  loc: Map<string, string>;
  brandNew: string[];
  /** Writes the id into the file; false when the file changed since the scan (nothing written). With [fresh], into the text it holds now. */
  stamp: (p: string, id: string, fresh?: boolean) => Promise<boolean>;
  /** Vault-wide ids, or null while the metadata cache is incomplete. */
  known: Map<string, string> | null;
}

const runFollowers = new WeakMap<SyncData, Set<(from: string, to: string) => void>>();

/** Calls [follow] on every rebase of [data] until the returned stop: a running sync holds folders (its tree) the rebase cannot reach. */
function followRebases(data: SyncData, follow: (from: string, to: string) => void): () => void {
  const set = runFollowers.get(data) ?? new Set();
  runFollowers.set(data, set);
  set.add(follow);
  return () => { set.delete(follow); };
}

/** A folder rename or move followed in the selection (in place), in the sync state and in a running sync's tree and selection. */
export function rebaseFolder(selection: Selection, data: SyncData, from: string, to: string): void {
  Object.assign(selection, renameFolder(selection, from, to));
  renameFolderInState(data, from, to);
  for (const follow of runFollowers.get(data) ?? []) follow(from, to);
}

/** Retires [folder] and remembers the stale copies it holds now. */
function retire({ vault, data }: SyncDeps, retired: string[], folder: string): void {
  retired.push(folder);
  data.retiredFiles = [...(data.retiredFiles ?? []), ...vault.markdownFiles().filter((p) => isUnder(lower(p), folder)).map(lower)];
}

/** A retired folder stops being one only once it is gone from the vault. */
async function liftRetired(deps: SyncDeps): Promise<void> {
  const { vault, selection, data } = deps;
  if (!data.retiredFolders) return;
  const live = new Set(vault.folders().map(lower));
  const retired = data.retiredFolders.filter((r) => live.has(r));
  let gone = data.retiredFolders.length - retired.length;
  // One renamed while Obsidian was closed (no rename event) holds only stale copies of notes tracked elsewhere: it stays
  // retired under its new name instead of turning into a new notebook.
  if (gone > 0) {
    const kept = new Set([...Object.values(data.notebooks).map((s) => lower(s.folder)), ...selection.pairs.map((p) => lower(p.folder))]);
    const tracked = new Map(Object.entries(data.notes).filter(([, s]) => !s.trashed).map(([id, s]) => [id, s.path]));
    const goneRetired = data.retiredFolders.filter((r) => !live.has(r));
    const files = vault.markdownFiles();
    for (const folder of vault.folders().sort(byDepthThenName)) {
      const k = lower(folder);
      if (gone === 0) break;
      if (kept.has(k) || retired.some((r) => isUnder(k, r))) continue;
      const inside = files.filter((p) => isUnder(lower(p), k));
      if (inside.length === 0) continue;
      const ids = await Promise.all(inside.map(async (p) => readDoitId(await vault.read(p))));
      // A stale copy sits next to its live file; a file moved into a new folder has left its tracked path. A file the user
      // moved into the retired folder before it was renamed is tracked there: its tracked path, rebased onto the new name, is in the folder.
      const stale = (id: string | null) => {
        if (id === null || !tracked.has(id)) return false;
        const t = lower(tracked.get(id)!);
        if (!isUnder(t, k) && vault.exists(tracked.get(id)!)) return true;
        return goneRetired.some((r) => isUnder(t, r) && inside.some((q) => lower(q) === rebase(t, r, k)));
      };
      if (ids.every(stale)) { retire(deps, retired, k); gone--; }
    }
  }
  if (retired.length > 0) data.retiredFolders = retired; else delete data.retiredFolders;
  const files = new Set(vault.markdownFiles().map(lower));
  const stale = (data.retiredFiles ?? []).filter((p) => files.has(p) && retired.some((r) => isUnder(p, r)));
  if (stale.length > 0) data.retiredFiles = stale; else delete data.retiredFiles;
}

/**
 * The vault's spelling of [path] when it differs only by case and the file system treats the two as one folder (Windows,
 * macOS); null otherwise. On a case-sensitive one (Linux) such a folder is a different, unrelated folder.
 */
export async function caseVariant(vault: VaultPort, path: string): Promise<string | null> {
  const cased = vault.folders().find((f) => lower(f) === lower(path));
  return cased !== undefined && cased !== path && (await vault.resolves(path)) ? cased : null;
}

/**
 * A folder renamed only by case while Obsidian was closed sent no rename event: the selection and the state take the
 * vault's spelling, so every later (case-sensitive) comparison of them with each other and with the vault holds. The
 * selection is changed in place, like the state, and the plugin saves both after the run.
 */
async function adoptVaultSpelling({ vault, selection, data }: SyncDeps): Promise<void> {
  const respelled = async (folder: string): Promise<[string, string] | null> => {
    let cur = '';
    for (const part of folder.split('/')) {
      cur = join(cur, part);
      if (vault.exists(cur)) continue;
      const cased = await caseVariant(vault, cur);
      return cased === null ? null : [cur, cased];
    }
    return null;
  };
  for (;;) {
    let hit: [string, string] | null = null;
    for (const folder of [...selection.pairs.map((p) => p.folder), ...selection.excludedFolders, ...Object.values(data.notebooks).map((s) => s.folder)]) {
      hit = await respelled(folder);
      if (hit) break;
    }
    if (!hit) return;
    rebaseFolder(selection, data, hit[0], hit[1]);
  }
}

/** Grant, notebooks, the tree this selection syncs. */
async function openRun(deps: SyncDeps, report: SyncReport): Promise<Ctx> {
  await adoptVaultSpelling(deps);
  const { api, vault, bases, selection, data } = deps;
  const me = api.userId();
  const rnd = () => { const b = deps.random(4); return ((b[0]! << 24 | b[1]! << 16 | b[2]! << 8 | b[3]!) >>> 0) / 2 ** 32; };
  const newId = () => uuidv7(deps.now().getTime(), deps.random);
  const told = new Set<string>();
  const tell = (key: Key, params?: Record<string, string>) => {
    const k = key + JSON.stringify(params ?? {});
    if (!told.has(k)) { told.add(k); deps.notify({ key, params }); }
  };

  const writable = await api.grantWritable();
  const notebooks = await api.listNotebooks();
  const memberships = await api.listMemberships();
  const byId = new Map(notebooks.map((n) => [n.id, n]));
  let plan = planSelection(selection, notebooks, data);
  // A notebook the selection now puts somewhere else (ticked again into another folder, placed differently, or a sub-notebook
  // folder moved out of the tree) starts over at the new place. Its old folder keeps its files and is retired: never read as a
  // new notebook, and never taken over again, which would merge its stale copies.
  if (plan.restarted.size > 0) {
    const live = new Set(vault.folders().map(lower));
    const retired = data.retiredFolders ?? [];
    for (const id of plan.restarted) {
      const old = data.notebooks[id]?.folder;
      if (old === undefined || !live.has(lower(old)) || retired.some((r) => isUnder(lower(old), r))) continue;
      retire(deps, retired, lower(old));
      if (coversFolder(selection, old)) tell('noticeFolderRetired', { folder: old });
    }
    if (retired.length > 0) data.retiredFolders = retired;
    for (const id of plan.restarted) delete data.notebooks[id];
    for (const [id, n] of Object.entries(data.notes)) if (plan.restarted.has(n.notebookId)) { delete data.notes[id]; await bases.remove(id); }
    data.syncedNotebooks = data.syncedNotebooks.filter((id) => !plan.restarted.has(id));
  }
  await liftRetired(deps);
  plan = planSelection(selection, notebooks, data);
  for (const folder of plan.blocked) tell('noticeFolderUnavailable', { folder });
  // A pair folder that vanished while notes are tracked in it (renamed behind the plugin's back, or removed) stops its
  // branch for this run: its files are missing, which must not read as deletes.
  const lostFolders = selection.pairs.map((p) => p.folder).filter((folder) => {
    if (vault.exists(folder)) return false;
    const branch = new Set(plan.tree.filter((n) => n.rootFolder === folder).map((n) => n.nb.id));
    return Object.values(data.notes).some((s) => branch.has(s.notebookId));
  });
  for (const folder of lostFolders) tell('noticeSyncedFolderMissing', { folder });
  const tree = plan.tree.filter((n) => !lostFolders.includes(n.rootFolder));
  const treeIds = new Set(tree.map((n) => n.nb.id));
  const canWrite = (nbId: string) => {
    const nb = byId.get(nbId);
    return writable && nb !== undefined && roleOf(nb, me, memberships) !== 'viewer';
  };
  const denied = (path: string) => tell(writable ? 'noticeNotUploadedViewer' : 'noticeNotUploadedReadOnly', { file: basename(path) });
  const nbFolder = (id: string) => data.notebooks[id]!.folder;
  const used = new Set<string>();
  const refreshUsed = () => { used.clear(); for (const p of [...vault.folders(), ...vault.markdownFiles()]) used.add(lower(p)); };
  refreshUsed();
  const taken = (path: string) => vault.exists(path) || used.has(lower(path));
  const reserve = (path: string) => { used.add(lower(path)); };
  const release = (path: string) => { used.delete(lower(path)); };
  const ensureFolder = async (folder: string) => {
    let cur = '';
    for (const part of folder.split('/')) {
      cur = join(cur, part);
      if (vault.exists(cur)) continue;
      const cased = await caseVariant(vault, cur);
      if (cased !== null) { cur = cased; continue; }
      // A name only reserved this run is not in the vault yet; a case variant the file system does not resolve (Linux) is another folder.
      if (!taken(cur) || vault.folders().some((f) => lower(f) === lower(cur))) { await vault.createFolder(cur); reserve(cur); }
    }
    return cur;
  };
  return { deps, report, me, writable, notebooks, memberships, byId, plan, tree, treeIds, rnd, newId, tell, canWrite, denied, nbFolder, ensureFolder, taken, reserve, release, refreshUsed };
}

/** Remote notes. Nothing after this touches the vault until these succeed. */
async function fetchRemote(c: Ctx): Promise<Remote> {
  const { api, data } = c.deps;
  const { treeIds } = c;
  const remote = new Map<string, RemoteNote>();
  const ingest = (rows: RemoteNote[], all = false) => {
    for (const r of rows) {
      const prev = remote.get(r.id);
      if ((all || treeIds.has(r.notebook_id) || data.notes[r.id] !== undefined) && (!prev || r.version >= prev.version)) remote.set(r.id, r);
    }
  };
  const fresh = [...treeIds].filter((id) => !data.syncedNotebooks.includes(id));
  // With no cursor the paging below returns every note anyway.
  if (data.cursor && fresh.length > 0) ingest(await api.notesIn(fresh));
  let last: Cursor | null = null;
  let from: Cursor | null = data.cursor ? { updatedAt: new Date(parseMs(data.cursor.updatedAt) - OVERLAP_MS).toISOString(), id: NIL_ID } : null;
  for (;;) {
    const page = await api.notesSince(from, PAGE);
    ingest(page);
    const tail = page[page.length - 1];
    if (tail) last = from = { updatedAt: tail.updated_at, id: tail.id };
    if (page.length < PAGE) break;
  }
  for (const [id, r] of remote) if (data.notes[id]?.version === r.version) remote.delete(id);
  const taskIds = new Set<string>();
  for (const r of remote.values()) if (r.deleted_at === null && !r.is_template) for (const t of idsIn(r.content, 'task')) taskIds.add(t);
  const taskTitles = taskIds.size > 0 ? await api.taskTitles([...taskIds]) : {};
  // Links to notes outside the synced set carry the title, so read the ones we have not fetched.
  const linked = new Set<string>();
  for (const r of remote.values()) if (r.deleted_at === null && !r.is_template) for (const n of idsIn(r.content, 'note')) if (!remote.has(n) && data.notes[n] === undefined) linked.add(n);
  const linkedTitles = new Map((linked.size > 0 ? await api.notesByIds([...linked]) : []).map((n) => [n.id, n.title]));
  return { remote, ingest, last, taskTitles, linkedTitles };
}

/** Notebooks <-> folders: remote renames and moves, local ones, and notebooks for new local folders. */
async function syncFolders(c: Ctx): Promise<Folders> {
  const { deps, report, me, writable, notebooks, byId, tree, treeIds, rnd, newId, tell, nbFolder, ensureFolder, taken, refreshUsed } = c;
  const { api, vault, selection, data } = deps;
  const folderNb = new Map<string, string>();
  const live = liveIds(notebooks);
  const children = liveChildren(notebooks);
  const freshNotebooks = new Set<string>();
  const folderTaken = (p: string, self: string) =>
    Object.entries(data.notebooks).some(([id, s]) => id !== self && lower(s.folder) === lower(p)) ||
    (taken(p) && lower(p) !== lower(data.notebooks[self]?.folder ?? '\0'));
  const moveFolder = async (id: string, to: string) => {
    const from = nbFolder(id);
    if (from === to) return;
    if (vault.exists(from)) { await ensureFolder(dirname(to)); await vault.rename(from, to); refreshUsed(); }
    rebaseFolder(selection, data, from, to);
  };
  const uniqueFolder = (id: string, parent: string, name: string) =>
    join(parent, uniqueName(sanitizeFileName(name), (n) => folderTaken(join(parent, n), id)));
  const nbAtFolder = (folder: string): string | null => {
    // Tree notebooks later in the loop may have no state yet.
    for (const id of treeIds) if (data.notebooks[id]?.folder === folder) return id;
    return null;
  };
  const nullRoots = () => selection.pairs.filter((p) => p.notebookId === null).map((p) => p.folder);

  // The user renamed a synced folder without the rename event reaching the state (e.g. Obsidian was closed).
  // Folders of the unticked notebooks the plugin knew (only one with state had a folder; one that never synced has only a planned
  // name): where its files were, and where the pair now covering it would put it (they differ once it synced through a pair of its own).
  // Both, even a planned folder never made: a same-named folder is then left unticked once with a notice, which beats an upload.
  const untickedNotebookFolders = () => planSelection(selection, notebooks, data).dropped
    .filter((n) => selection.excludedNotebooks.includes(n.nb.id) && data.notebooks[n.nb.id] !== undefined)
    .flatMap((n) => [...new Set([data.notebooks[n.nb.id]!.folder, n.folder])]);
  const renamedFolderOf = async (id: string, lost: string): Promise<string | null> => {
    const claimed = new Set(Object.values(data.notebooks).map((s) => s.folder));
    const byFolder = new Map<string, string[]>();
    for (const p of vault.markdownFiles()) {
      const folder = dirname(p);
      if (claimed.has(folder) || !c.plan.folderTicked(folder)) continue;
      const nid = readDoitId(await vault.read(p));
      if (nid !== null) byFolder.set(folder, [...(byFolder.get(folder) ?? []), nid]);
    }
    // A note moved into an unticked subfolder before the rename still has its old path directly in the vanished folder, so that
    // subfolder would qualify: one whose path ends like an unticked descendant's (relative to [lost]) is never the renamed folder.
    const below = [
      ...selection.excludedFolders,
      ...untickedNotebookFolders(),
    ].filter((e) => e !== lost && isUnder(e, lost)).map((e) => e.slice(lost.length + 1));
    const hits = [...byFolder]
      // Only notes that sat directly in the vanished folder reveal it: one that moved into a subfolder would point at that subfolder.
      .filter(([folder, ids]) => ids.every((n) => data.notes[n]?.notebookId === id && dirname(data.notes[n]!.path) === lost) && !below.some((r) => folder === r || folder.endsWith(`/${r}`)))
      .map(([folder]) => folder);
    // Several qualify: a guess could pick a folder holding unticked files, so none is taken (the exclusion guard below takes over).
    return hits.length === 1 ? hits[0]! : null;
  };

  for (const node of tree) {
    const { nb } = node;
    const s = data.notebooks[nb.id];
    const parentFolder = node.root ? null : node.parentId ? nbFolder(node.parentId) : node.parentFolder;
    if (!s) {
      const folder = await ensureFolder(node.folder);
      data.notebooks[nb.id] = { folder, name: nb.name, parentId: visibleParent(nb, live), version: nb.version, parentFolder };
      continue;
    }
    if (parentFolder === null) { Object.assign(s, { folder: lower(s.folder) === lower(node.rootFolder) ? s.folder : node.rootFolder, name: nb.name, parentId: visibleParent(nb, live), version: nb.version, parentFolder }); continue; }

    if (!vault.exists(s.folder)) {
      const found = await renamedFolderOf(nb.id, s.folder);
      if (found) rebaseFolder(selection, data, s.folder, found);
    }
    const base = basename(s.folder);
    // A folder that differs from the name only by case is an existing vault folder the notebook adopted, not a rename.
    const renamed = !isDerivedName(base, sanitizeFileName(s.name)) && lower(cap(base, NAME_MAX)) !== lower(s.name);
    if (nb.name !== s.name || visibleParent(nb, live) !== s.parentId) {
      const to = nb.name !== s.name ? uniqueFolder(nb.id, parentFolder, nb.name) : join(parentFolder, base);
      // do-it wins over a rename or move done in the vault; the user hears of the one that is dropped.
      const dropsRename = renamed && lower(basename(to)) !== lower(base);
      const dropsMove = s.parentFolder != null && lower(dirname(s.folder)) !== lower(s.parentFolder) && lower(dirname(to)) !== lower(dirname(s.folder));
      if (dropsRename || dropsMove) tell('noticeVaultRenameDiscardedFolder', { folder: s.folder });
      await moveFolder(nb.id, to);
      Object.assign(s, { name: nb.name, parentId: visibleParent(nb, live), version: nb.version, parentFolder });
      continue;
    }

    const moved = lower(dirname(s.folder)) !== lower(parentFolder);
    s.version = nb.version;
    if (!renamed && !moved) { s.parentFolder = parentFolder; continue; }

    const undo = async (key: Key) => {
      tell(key, { folder: s.folder });
      await moveFolder(nb.id, uniqueFolder(nb.id, parentFolder, s.name));
      s.parentFolder = parentFolder;
    };
    if (nb.is_general) { await undo('noticeGeneralProtected'); continue; }
    if (nb.owner_id !== me) { await undo('noticeNotOwnerRename'); continue; }
    if (!writable) { await undo('noticeFolderNotUploadedReadOnly'); continue; }
    const parentId = nbAtFolder(dirname(s.folder)) ?? (nullRoots().includes(dirname(s.folder)) ? null : undefined);
    if (parentId === undefined) continue; // moved out of the synced tree: nothing to tell do-it
    // notebooks_tree_guard rejects a parent of another owner and a subtree that would pass the depth cap.
    if (moved && parentId !== null && (byId.get(parentId)!.owner_id !== nb.owner_id || depthOf(parentId, byId) + heightOf(nb.id, notebooks) > NOTEBOOK_MAX_DEPTH)) {
      await undo('noticeMoveRefused');
      continue;
    }
    const res = await api.patchNotebook(nb.id, nb.version, { ...(renamed ? { name: cap(base, NAME_MAX) } : {}), ...(moved ? { parent_id: parentId } : {}) });
    if (res === 'stale' || res === 'missing') continue;
    if (res === 'refused') { await undo(moved ? 'noticeMoveRefused' : 'noticeNotOwnerRename'); continue; }
    Object.assign(s, { name: res.name, parentId: res.parent_id, version: res.version, parentFolder: dirname(s.folder) });
    report.pushed++;
    if (moved && res.parent_id !== parentId) {
      tell('noticeParentMismatch', { folder: s.folder });
      await moveFolder(nb.id, join(parentFolder, base));
      s.parentFolder = parentFolder;
    }
  }
  // An unticked folder, or the folder of an unticked notebook, that is gone may have moved with a folder above it that no tracked
  // note reveals (renamed or moved while Obsidian was closed), and its files would upload. Same-named folders the selection
  // covers are left unticked too: this only ever adds exclusions (the vanished one stays, so it is unticked again if it comes
  // back), never rebases a pair or the state on a guess.
  // shortcut: an unticked folder renamed itself while Obsidian was closed (new name) is not recognised and uploads, and a renamed
  // ancestor with no tracked note directly in it gets a duplicate notebook (its unticked child stays out); upgrade by matching on
  // file contents if that proves common.
  const claimedExact = new Set([...selection.pairs.map((p) => p.folder), ...Object.values(data.notebooks).map((s) => s.folder)]);
  const allFolders = vault.folders();
  // A folder the user ticked again after the guard left it unticked is not added a second time (its vanished exclusion stays).
  const guarded = (selection.guardedFolders ?? []).filter((g) => allFolders.includes(g));
  for (const e of [...selection.excludedFolders, ...untickedNotebookFolders()]) {
    if (vault.exists(e)) continue;
    const maybe = allFolders.filter((f) => basename(f) === basename(e) && coversFolder(selection, f) && !claimedExact.has(f) && !selection.excludedFolders.some((x) => isUnder(f, x)) && !guarded.includes(f));
    for (const f of maybe) { selection.excludedFolders.push(f); guarded.push(f); tell('noticeExcludedFolderMaybeMoved', { folder: f }); }
  }
  if (guarded.length > 0) selection.guardedFolders = guarded; else delete selection.guardedFolders;
  // Renames and moves above changed folders: ask the plan again.
  c.plan = planSelection(selection, notebooks, data);
  for (const id of treeIds) if (c.plan.folderTicked(nbFolder(id))) folderNb.set(nbFolder(id), id);

  // New local folders become notebooks, parents first.
  const pending = (data.pendingFolders ??= {});
  for (const folder of vault.folders().sort(byDepthThenName)) {
    const k = lower(folder);
    if (folderNb.has(folder) || selection.pairs.some((p) => p.folder === folder) || !c.plan.folderTicked(folder)) continue;
    const above = dirname(folder);
    const parentId = folderNb.get(above) ?? (nullRoots().includes(above) ? null : undefined);
    if (parentId === undefined) continue;
    const parent = parentId === null ? null : byId.get(parentId)!;
    if ((parent ? depthOf(parent.id, byId) : 0) + 1 > NOTEBOOK_MAX_DEPTH) { tell('noticeDepth', { folder }); continue; }
    if (parent && parent.owner_id !== me) { tell('noticeSharedFolder', { folder }); continue; }
    if (!writable) { tell('noticeFolderNotUploadedReadOnly', { folder }); continue; }
    const siblings = children(parentId);
    // The id is fixed before the insert, so a lost answer or a crash is followed by the same insert (which the server ignores), not a second notebook.
    // A key shared by two folders that differ only by case (Linux) may hold an id a notebook already took for the other one.
    if (pending[k] === undefined || data.notebooks[pending[k]] !== undefined) { pending[k] = newId(); await deps.persist?.(); }
    const id = pending[k]!;
    const row = await api.insertNotebook({
      id, owner_id: me, name: cap(basename(folder), NAME_MAX), parent_id: parentId,
      order_key: orderKeyAfter(maxKey(siblings.map((n) => n.order_key)), rnd), created_at: deps.now().toISOString(),
    });
    delete pending[k];
    if (!row) { tell('noticeSharedFolder', { folder }); continue; }
    let final = row;
    if (row.parent_id !== parentId) {
      // The server silently puts a notebook with a missing or too-deep parent at top level.
      const fix = await api.patchNotebook(id, row.version, { parent_id: parentId });
      if (typeof fix === 'string' || fix.parent_id !== parentId) tell('noticeParentMismatch', { folder });
      if (typeof fix !== 'string') final = fix;
    }
    notebooks.push(final);
    byId.set(id, final);
    data.notebooks[id] = { folder, name: final.name, parentId: final.parent_id, version: final.version, parentFolder: dirname(folder) };
    report.pushed++;
    if (final.parent_id === parentId) { treeIds.add(id); freshNotebooks.add(id); folderNb.set(folder, id); }
  }
  // A planned id is dropped once its folder is gone or a notebook state claims it (a lost insert answer that came back through the tree).
  const folderKeys = new Set(vault.folders().map(lower));
  const stateFolders = new Set(Object.values(data.notebooks).map((s) => lower(s.folder)));
  for (const k of Object.keys(pending)) if (!folderKeys.has(k) || stateFolders.has(k)) delete pending[k];
  return { folderNb, freshNotebooks };
}

/** Every .md under a synced folder: which id each carries, which are new, and duplicate ids made unique. */
async function scanLocal(c: Ctx, folderNb: Map<string, string>): Promise<Scan> {
  const { deps, newId, tell } = c;
  const { vault, bases, data } = deps;
  const texts = new Map<string, string>();
  for (const p of vault.markdownFiles().sort()) if (folderNb.has(dirname(p))) texts.set(p, await vault.read(p));
  const byDoit = new Map<string, string[]>();
  const idless: string[] = [];
  for (const [p, text] of texts) {
    const id = readDoitId(text);
    if (id === null) idless.push(p);
    else byDoit.set(id, [...(byDoit.get(id) ?? []), p]);
  }
  const stamp = async (p: string, id: string, fresh = false): Promise<boolean> => {
    const was = fresh ? await vault.read(p) : texts.get(p)!;
    const t = withDoitId(was, id);
    if (!(await vault.writeIf(p, was, t))) return false;
    texts.set(p, t);
    byDoit.set(id, [p]);
    return true;
  };
  const statePath = new Map(Object.entries(data.notes).filter(([, s]) => !s.trashed).map(([id, s]) => [s.path, id]));
  // A stale copy left in a retired folder is not "the note moved elsewhere": the live file is the one that counts. A file the user moved there is.
  const all = vault.doitIds();
  // shortcut: a stale copy deleted and the live file moved onto its exact path, both while Obsidian is closed, reads as a stale copy and the note goes to Trash (restorable); on Linux, since the paths are kept lower-cased, a folder that differs from a retired one only by case counts as retired (its new files do not sync, a file moved there trashes its note even with Obsidian open); track file contents per retired path (exact case) if this shows up.
  const stale = new Set(data.retiredFiles);
  const known = all && new Map([...all].filter(([p]) => !stale.has(lower(p))));
  const knownIds = new Set(known?.values());
  // The do-it form of an id-less file, with links resolved through the tracked paths only.
  const formOf = (p: string) => toDoit(stripDoitId(texts.get(p)!), {
    linkFor: () => null, noteTitle: () => null, taskTitle: () => null,
    resolve: (linktext) => { const q = vault.resolveLink(linktext, p); return q === null ? null : statePath.get(q) ?? null; },
  });
  const brandNew: string[] = [];
  for (const p of idless) {
    const id = statePath.get(p);
    if (id === undefined || byDoit.has(id)) { brandNew.push(p); continue; }
    // A tracked path whose file lost its id. It is the same note only when the id is nowhere else in the vault and the
    // text is unchanged; anything else is a different file that took the path (the note moved, or the text was rewritten).
    if (known === null) continue; // the metadata cache is incomplete: cannot tell, so leave the file alone this run
    if (!knownIds.has(id) && formOf(p) === ((await bases.get(id)) ?? '')) { await stamp(p, id); continue; }
    if (!knownIds.has(id)) { delete data.notes[id]; await bases.remove(id); }
    brandNew.push(p);
  }
  for (const [id, paths] of [...byDoit]) {
    if (paths.length < 2) continue;
    const keep = paths.find((p) => p === data.notes[id]?.path) ?? paths[0]!;
    byDoit.set(id, [keep]);
    for (const p of paths) {
      if (p === keep) continue;
      if (!(await stamp(p, newId()))) continue;
      tell('noticeDuplicateId', { file: basename(p) });
    }
  }
  const loc = new Map([...byDoit].map(([id, paths]) => [id, paths[0]!]));
  return { texts, loc, brandNew, stamp, known };
}

/** Every note, per id, then the links that could not be rendered before their targets existed. */
async function syncNotes(c: Ctx, rem: Remote, folders: Folders, scan: Scan): Promise<void> {
  const { deps, report, me, byId, treeIds, newId, rnd, tell, canWrite, denied, nbFolder, ensureFolder, taken, reserve, release } = c;
  const { api, vault, bases, selection, data } = deps;
  const { remote, ingest, taskTitles, linkedTitles } = rem;
  const { folderNb, freshNotebooks } = folders;
  const { texts, loc, brandNew, stamp, known: idPaths } = scan;
  let newFileDenied = false;

  const pathOf = new Map<string, string>();
  const idAt = new Map<string, string>();
  const setPath = (id: string, p: string | null) => {
    const old = pathOf.get(id);
    if (old !== undefined) idAt.delete(old);
    if (p === null) pathOf.delete(id); else { pathOf.set(id, p); idAt.set(p, id); }
  };
  for (const [id, p] of loc) setPath(id, p);
  // The vault-wide id → path view; with no cache entry for some file it cannot rule out "moved elsewhere", so nothing is deleted.
  const idPathOf = new Map([...(idPaths ?? [])].map(([p, id]) => [id, p]));
  let renamedAny = false;

  // Link texts a tracked file used to have: Obsidian only rewrites links to a renamed file when its own setting says so.
  const aliasIndex = new Map<string, string[]>();
  const indexAliases = (id: string, S: NoteState) => {
    for (const a of S.aliases ?? []) aliasIndex.set(a, [...new Set([...(aliasIndex.get(a) ?? []), id])]);
  };
  for (const [id, S] of Object.entries(data.notes)) if (!S.trashed) indexAliases(id, S);
  const rememberName = (id: string, S: NoteState, oldPath: string) => {
    S.aliases = [...new Set([...(S.aliases ?? []), lower(stem(oldPath)), lower(oldPath.replace(/\.md$/i, ''))])].slice(-6);
    indexAliases(id, S);
  };

  const unknown = [...loc.keys()].filter((id) => data.notes[id] === undefined && !remote.has(id));
  if (unknown.length > 0) ingest(await api.notesByIds(unknown), true);

  // A trashed note whose file is back: the poll will not return its row again, so read it.
  const comeBack = [...loc.keys()].filter((id) => data.notes[id]?.trashed && !data.notes[id]!.missing && !remote.has(id));
  if (comeBack.length > 0) ingest(await api.notesByIds(comeBack), true);

  const ctxFor = (source: string): LinkContext => ({
    linkFor: (id) => { const p = pathOf.get(id); return p !== undefined && vault.exists(p) ? vault.linkText(p, source) : null; },
    noteTitle: (id) => data.notes[id]?.title ?? remote.get(id)?.title ?? linkedTitles.get(id) ?? null,
    taskTitle: (id) => taskTitles[id] ?? null,
    resolve: (linktext) => {
      // The metadata cache can lag a file written a moment ago, so fall back to our own paths.
      let p = vault.resolveLink(linktext, source);
      if (p === null) {
        const want = lower(`${linktext}.md`);
        const hits = [...idAt.keys()].filter((q) => lower(q) === want || lower(q).endsWith(`/${want}`));
        p = hits.length === 1 ? hits[0]! : null;
      }
      if (p !== null) return idAt.get(p) ?? null;
      const named = aliasIndex.get(lower(linktext));
      return named?.length === 1 ? named[0]! : null;
    },
  });
  const localForm = (text: string, path: string) => toDoit(stripDoitId(text), ctxFor(path));

  const drop = async (id: string) => { delete data.notes[id]; await bases.remove(id); setPath(id, null); };
  const refresh = async (id: string) => { const [row] = await api.notesByIds([id]); if (row) remote.set(id, row); };
  const refused = new Set<string>();
  // Notes whose patch was refused because of the move: the retry sends the rest without it.
  const refusedMove = new Set<string>();
  // A retry (stale row, refused move) inserts the same conflict copy again, which the server ignores: count it once.
  const copyCounted = new Set<string>();
  // The do-it text each file got this run, and the exact file text: the link pass may only replace that, never what the user typed since.
  const written = new Map<string, { content: string; text: string }>();

  const lastKeys = new Map<string, string | null>();
  const nextKey = async (nbId: string) => {
    if (!lastKeys.has(nbId)) lastKeys.set(nbId, freshNotebooks.has(nbId) ? null : maxKey((await api.notesIn([nbId])).map((n) => n.order_key)));
    const key = orderKeyAfter(lastKeys.get(nbId)!, rnd);
    lastKeys.set(nbId, key);
    return key;
  };

  // Links are metadata: a task the user cannot read, or a refusal, never stops the run. False means some link did not
  // land, and the caller flags the note so a later run writes them again.
  const linkTasks = async (id: string, before: string, after: string): Promise<boolean> => {
    const was = idsIn(before, 'task');
    const is = idsIn(after, 'task');
    const added = [...is].filter((t) => !was.has(t));
    const removed = [...was].filter((t) => !is.has(t));
    try {
      // Removals first: the retry of a flagged note only re-adds, so a refused addition must not skip them.
      if (removed.length > 0) await api.softDeleteNoteTasks(await Promise.all(removed.map((t) => noteTaskId(id, t))), deps.now().toISOString());
      if (added.length > 0) {
        // A task this account cannot read (deleted, or not shared) gets no link, as the server would refuse it.
        const readable = await api.taskTitles(added);
        const rows = await Promise.all(added.filter((t) => t in readable).map(async (t) => ({ id: await noteTaskId(id, t), note_id: id, task_id: t })));
        if (rows.length > 0 && (await api.upsertNoteTasks(rows)).length > 0) return false;
      }
    } catch (e) {
      if (e instanceof ApiError) return false;
      throw e;
    }
    return true;
  };
  const linkFailed = new Set<string>();
  // Flags the note before the call, so a run that dies in the middle still leaves the flag behind.
  const syncLinks = async (id: string, S: NoteState, before: string, after: string) => {
    const was = S.linksPending === true;
    S.linksPending = true;
    if (await linkTasks(id, before, after)) { if (!was) delete S.linksPending; } else linkFailed.add(id);
  };

  // Creates the file for a server row and starts tracking it.
  const writeNew = async (id: string, srv: Srv) => {
    if (!treeIds.has(srv.notebook_id)) { await drop(id); return; } // the note lives in a notebook we do not sync
    const folder = nbFolder(srv.notebook_id);
    const name = uniqueName(sanitizeFileName(srv.title), (n) => taken(join(folder, `${n}.md`)));
    const path = join(folder, `${name}.md`);
    await ensureFolder(folder);
    const text = withDoitId(toVault(srv.content, ctxFor(path)), id);
    await vault.create(path, text);
    written.set(id, { content: srv.content, text });
    reserve(path);
    await bases.set(id, srv.content);
    data.notes[id] = { path, baseCapturedAt: srv.updated_at, title: srv.title, version: srv.version, notebookId: srv.notebook_id, trashed: false };
    setPath(id, path);
    report.pulled++;
  };

  const trashRemote = async (id: string, S: NoteState, R: RemoteNote, path: string | undefined) => {
    if (path !== undefined && vault.exists(path)) {
      // A local edit the server never saw must not go to the trash with the note: keep the file, stop tracking.
      if (localForm(await vault.read(path), path) !== ((await bases.get(id)) ?? '')) {
        await drop(id);
        tell('noticeTrashedWhileEdited', { file: basename(path) });
        return;
      }
      await vault.trash(path);
      release(path);
      setPath(id, null);
      report.pulled++;
    }
    S.trashed = true;
    S.version = R.version;
  };

  // New files that cannot go up are left as they are, with one notice per run rather than one per file.
  const canInsert = (path: string): boolean => {
    if (codePoints(stem(path)) > NOTE_TITLE_MAX || codePoints(localForm(texts.get(path)!, path)) > NOTE_CONTENT_MAX) {
      tell('noticeTooLong', { file: basename(path) });
      return false;
    }
    if (canWrite(folderNb.get(dirname(path))!)) return true;
    if (!newFileDenied) { newFileDenied = true; denied(path); }
    return false;
  };

  // A file whose id the server does not know becomes a new note. [foreignId]: the id came from the file, so the server may
  // hold a row with it that this client cannot see; the file then gets an id of its own.
  const insertLocal = async (path: string, id: string, foreignId = false): Promise<void> => {
    const nbId = folderNb.get(dirname(path))!;
    const content = localForm(texts.get(path)!, path);
    const insert = async (rowId: string) =>
      api.insertNote({ id: rowId, owner_id: me, notebook_id: nbId, title: stem(path), content, order_key: await nextKey(nbId), created_at: deps.now().toISOString() });
    let row = await insert(id);
    if (!row && foreignId) {
      // Insert first, stamp after: nothing is written to a file that cannot go up, and the derived id makes a retry idempotent.
      const own = await noteReidId(id, content);
      row = await insert(own);
      if (row) {
        // The row is up: if the user typed meanwhile, the id still goes into what the file holds now, so the next run finds the note and uploads the typing.
        if (!(await stamp(path, own)) && !(await stamp(path, own, true))) return;
        setPath(id, null);
        id = own;
      }
    }
    if (!row) return denied(path);
    await bases.set(id, content);
    const S: NoteState = { path, baseCapturedAt: row.updated_at, title: row.title, version: row.version, notebookId: row.notebook_id, trashed: false };
    data.notes[id] = S;
    setPath(id, path);
    report.pushed++;
    await syncLinks(id, S, '', content);
  };

  // A file with a server row but no state: same text means it is the same note; otherwise merge against an empty base (a conflict copy).
  const adopt = async (id: string, R: RemoteNote | undefined, path: string): Promise<boolean> => {
    if (!R) { if (canInsert(path)) await insertLocal(path, id, true); return false; }
    if (R.deleted_at !== null || !treeIds.has(R.notebook_id)) return false;
    const same = localForm(texts.get(path)!, path) === R.content;
    await bases.set(id, same ? R.content : '');
    // The notebook of the folder it sits in, not the remote one: a note moved to this notebook in do-it while its file stayed behind reads as a do-it move, not a local one.
    data.notes[id] = { path, baseCapturedAt: same ? R.updated_at : '', title: R.title, version: R.version, notebookId: folderNb.get(dirname(path)) ?? R.notebook_id, trashed: false };
    return syncNoteOnce(id);
  };

  // The circuit breaker for a vault that merely looks emptied: when a notebook, or the run as a whole, is missing more
  // than MASS_DELETE_MIN files and more than half of its tracked notes, none of those deletes is sent. The user lets them
  // through with confirmedDeletes (ids copied from heldDeletes), so a real bulk delete is not stuck behind the breaker.
  const confirmed = new Set(data.confirmedDeletes ?? []);
  const hold = new Set<string>();
  const heldNow = new Set<string>();
  if (idPaths !== null) {
    const tracked = new Map<string, number>();
    const lost = new Map<string, string[]>();
    let live = 0;
    for (const [id, S] of Object.entries(data.notes)) {
      if (S.trashed || !treeIds.has(S.notebookId) || !data.syncedNotebooks.includes(S.notebookId)) continue;
      live++;
      tracked.set(S.notebookId, (tracked.get(S.notebookId) ?? 0) + 1);
      if (loc.has(id) || vault.exists(S.path) || idPathOf.has(id) || remote.get(id)?.deleted_at || confirmed.has(id)) continue;
      lost.set(S.notebookId, [...(lost.get(S.notebookId) ?? []), id]);
    }
    const total = [...lost.values()].reduce((n, l) => n + l.length, 0);
    const runWide = total > MASS_DELETE_MIN && total * 2 > live;
    for (const [nbId, l] of lost) {
      if (runWide || (l.length > MASS_DELETE_MIN && l.length * 2 > tracked.get(nbId)!)) for (const id of l) hold.add(id);
    }
  }

  // The file is gone from the synced folders: a delete in the vault, unless the guards below say otherwise.
  const gone = async (id: string, S: NoteState, R: RemoteNote | undefined, base: string): Promise<boolean> => {
    if (vault.exists(S.path)) return false;
    if (idPaths === null) return false;
    // Moved out of the synced folders: stop syncing it but keep the state, so it is neither deleted nor re-created.
    const elsewhere = idPathOf.get(id);
    if (elsewhere !== undefined) { S.path = elsewhere; return false; }
    if (!treeIds.has(S.notebookId) || !isUnder(S.path, nbFolder(S.notebookId)) || !c.plan.folderTicked(dirname(S.path))) return false;
    const srv: Srv = R ?? { title: S.title, content: base, notebook_id: S.notebookId, version: S.version, updated_at: S.baseCapturedAt };
    if (R && R.content !== base) { await writeNew(id, R); return false; } // edited in do-it meanwhile: keep it
    // A branch ticked again after its files were removed: they come back instead of reading as deletes.
    if (!data.syncedNotebooks.includes(S.notebookId)) { await writeNew(id, srv); return false; }
    if (!canWrite(S.notebookId)) { denied(S.path); await writeNew(id, srv); return false; }
    if (hold.has(id)) { heldNow.add(id); return false; }
    const res = await api.patchNote(id, srv.version, { deleted_at: deps.now().toISOString() });
    if (res === 'stale') { await refresh(id); return true; }
    if (res === 'refused') { denied(S.path); await writeNew(id, srv); return false; }
    if (res === 'missing') { markMissing(S); return false; }
    S.trashed = true;
    S.version = res.version;
    S.baseCapturedAt = res.updated_at;
    report.pushed++;
    return false;
  };

  const reconcile = async (id: string, S: NoteState, R: RemoteNote | undefined, base: string, path: string): Promise<boolean> => {
    const text = renamedAny ? await vault.read(path) : texts.get(path)!;
    const Lc = localForm(text, path);
    const srv: Srv = R ?? { title: S.title, content: base, notebook_id: S.notebookId, version: S.version, updated_at: S.baseCapturedAt };
    const nbHere = folderNb.get(dirname(path))!;
    const name = stem(path);
    const remoteNb = srv.notebook_id !== S.notebookId;
    if (remoteNb && !treeIds.has(srv.notebook_id)) { await drop(id); return false; } // moved to a notebook we do not sync

    const rc = srv.content !== base;
    const rt = srv.title !== S.title;
    const lc = Lc !== base;
    // Only a name the user actually changed is a title change: truncated or de-duplicated names are derived.
    const renamedHere = name !== S.title && !isDerivedName(name, sanitizeFileName(S.title));
    const lt = !rt && renamedHere;
    const ln = !remoteNb && nbHere !== S.notebookId;
    // do-it wins when both sides renamed or moved the note; the user hears of the vault change that is dropped.
    if ((rt && renamedHere && !isDerivedName(name, sanitizeFileName(srv.title))) || (remoteNb && nbHere !== S.notebookId && nbHere !== srv.notebook_id)) {
      tell('noticeVaultRenameDiscarded', { file: basename(path) });
    }
    if ((lc && codePoints(Lc) > NOTE_CONTENT_MAX) || (lt && codePoints(name) > NOTE_TITLE_MAX)) { tell('noticeTooLong', { file: basename(path) }); return false; }

    const wantsUpload = lc || lt || ln;
    const undo = (wantsUpload && !canWrite(S.notebookId)) || refused.has(id);
    // A move into a notebook the user cannot write is undone alone: the content and the title still go up.
    const undoMove = ln && (undo || !canWrite(nbHere) || refusedMove.has(id));
    if (undo && !refused.has(id)) denied(path);
    const push = !undo;

    let final = srv.content;
    let copy = false;
    const patch: NotePatch = {};
    if (push && lc) {
      if (!rc) { final = Lc; patch.content = Lc; }
      else if (Lc === srv.content) final = Lc;
      else {
        const m = diff3Merge(base, Lc, srv.content);
        if (m.hasConflicts || codePoints(m.mergedText) > NOTE_CONTENT_MAX) copy = true; else { final = m.mergedText; patch.content = final; }
      }
    }
    const title = push && lt ? name : srv.title;
    if (push && lt) patch.title = name;
    const nbFinal = push && ln && !undoMove ? nbHere : srv.notebook_id;
    if (push && ln && !undoMove) patch.notebook_id = nbHere;

    // Never overwrite the local text before it is safe on the server: the copy must be confirmed first.
    let copyRow: RemoteNote | null = null;
    let copyLinked = true;
    if (copy) {
      copyRow = await api.insertNote({
        id: await noteConflictId(id, S.baseCapturedAt, Lc), owner_id: me, notebook_id: srv.notebook_id, title: cap(`⚠ ${renamedHere ? name : S.title}`, NOTE_TITLE_MAX),
        content: Lc, order_key: await nextKey(srv.notebook_id), created_at: deps.now().toISOString(),
      });
      if (!copyRow) { denied(path); return false; }
      if (!copyCounted.has(copyRow.id)) { copyCounted.add(copyRow.id); report.pushed++; report.conflicts++; }
      copyLinked = await linkTasks(copyRow.id, '', Lc);
    }

    let version = srv.version;
    let stamped = srv.updated_at;
    if (Object.keys(patch).length > 0) {
      const res = await api.patchNote(id, srv.version, patch);
      if (res === 'stale') { await refresh(id); return true; }
      if (res === 'refused') {
        if (patch.notebook_id !== undefined) { refusedMove.add(id); return true; }
        denied(path);
        refused.add(id);
        return true;
      }
      if (res === 'missing') { markMissing(S); return false; } // purged or hidden: stop tracking, keep the file
      version = res.version;
      stamped = res.updated_at;
      report.pushed++;
      if (patch.content !== undefined) await syncLinks(id, S, base, patch.content);
    }

    // Told only now: an upload that was refused after all must not be reported as sent.
    if (undoMove && !undo) tell(lc || lt ? 'noticeMovedBackViewer' : 'noticeMovedBackViewerOnly', { file: basename(path) });

    if (copyRow && data.notes[copyRow.id] === undefined) {
      const dir = nbFolder(srv.notebook_id);
      await ensureFolder(dir);
      const copyPath = join(dir, `${uniqueName(sanitizeFileName(copyRow.title), (n) => taken(join(dir, `${n}.md`)))}.md`);
      await vault.create(copyPath, withDoitId(text, copyRow.id));
      reserve(copyPath);
      await bases.set(copyRow.id, Lc);
      data.notes[copyRow.id] = {
        path: copyPath, baseCapturedAt: copyRow.updated_at, title: copyRow.title, version: copyRow.version, notebookId: copyRow.notebook_id, trashed: false,
        ...(copyLinked ? {} : { linksPending: true }),
      };
      setPath(copyRow.id, copyPath);
      tell('noticeConflict', { title: S.title });
    }

    const pullTitle = rt || (undo && lt);
    const dir = remoteNb || undoMove ? nbFolder(nbFinal) : dirname(path);
    const want = pullTitle && !isDerivedName(name, sanitizeFileName(title)) ? sanitizeFileName(title) : name;
    const target = join(dir, `${uniqueName(want, (n) => lower(join(dir, `${n}.md`)) !== lower(path) && taken(join(dir, `${n}.md`)))}.md`);
    let cur = path;
    let touched = false;
    if (target !== path) {
      await ensureFolder(dir);
      await vault.rename(path, target);
      release(path);
      reserve(target);
      renamedAny = true;
      setPath(id, target);
      cur = target;
      touched = true;
    }
    if (final !== Lc) {
      const next = withDoitId(toVault(final, ctxFor(cur)), id);
      if (!(await vault.writeIf(cur, text, next))) {
        // Typed into since the scan. State and base stay as they were, so the next run merges the new text with what
        // the server holds now (a base moved to the merged text would read the remote half as a local deletion).
        if (cur !== S.path) { rememberName(id, S, S.path); S.path = cur; }
        return false;
      }
      written.set(id, { content: final, text: next });
      touched = true;
    }
    if (touched) report.pulled++;

    if (final !== base) await bases.set(id, final);
    if (lower(cur) !== lower(S.path)) rememberName(id, S, S.path);
    Object.assign(S, { path: cur, baseCapturedAt: stamped, title, version, notebookId: nbFinal, trashed: false });
    return false;
  };

  // The file of a trashed note is back (undeleted in the vault, or taken out of Obsidian's trash): the note comes back too.
  const restore = async (id: string, S: NoteState, R: RemoteNote, path: string): Promise<boolean> => {
    if (!canWrite(S.notebookId)) { denied(path); await drop(id); return false; } // keep the file; it is no longer tracked
    const res = await api.patchNote(id, R.version, { deleted_at: null });
    if (res === 'stale') { await refresh(id); return true; }
    if (res === 'refused') { denied(path); await drop(id); return false; }
    if (res === 'missing') { markMissing(S); return false; }
    report.pushed++;
    Object.assign(S, { trashed: false, version: res.version, baseCapturedAt: res.updated_at });
    remote.set(id, res);
    return reconcile(id, S, res, (await bases.get(id)) ?? '', path);
  };

  async function syncNoteOnce(id: string): Promise<boolean> {
    const S = data.notes[id];
    const R = remote.get(id);
    if (R?.is_template) return false;
    const path = loc.get(id);
    if (!S) {
      if (path !== undefined) return adopt(id, R, path);
      if (R && R.deleted_at === null && treeIds.has(R.notebook_id)) await writeNew(id, R);
      return false;
    }
    if (!treeIds.has(S.notebookId) && !(R && treeIds.has(R.notebook_id))) {
      // The notebook was deleted in do-it under a ticked folder: its notes arrive trashed. Anything else is an unticked branch.
      if (R?.deleted_at && !S.trashed && byId.get(S.notebookId)?.deleted_at && data.syncedNotebooks.includes(S.notebookId) && coversFolder(selection, dirname(S.path))) await trashRemote(id, S, R, path ?? S.path);
      return false;
    }
    if (S.trashed && !S.missing && path !== undefined) {
      if (!R) { S.missing = true; return false; } // the row is gone for good
      if (R.deleted_at) return restore(id, S, R, path);
    }
    if (R?.deleted_at) {
      if (!S.trashed) await trashRemote(id, S, R, path); else S.version = R.version;
      return false;
    }
    if (S.trashed) {
      if (!R) return false;
      S.trashed = false; // restored in do-it
      delete S.missing;
      if (path === undefined) { await writeNew(id, R); return false; }
    }
    const base = (await bases.get(id)) ?? '';
    return path === undefined ? gone(id, S, R, base) : reconcile(id, S, R, base, path);
  }

  // A stale write means the row moved on: re-read it and decide again (three tries, then the next run repairs it).
  const syncNote = async (id: string) => {
    for (let i = 0; i < 3; i++) if (!(await syncNoteOnce(id))) return;
  };

  // New files get their ids, and a place in the link map, before anything is rendered or uploaded, so links between them resolve.
  const staged: [string, string][] = [];
  for (const p of brandNew) {
    if (!canInsert(p)) continue;
    const id = newId();
    // The id goes into the file first, so a run that dies after the insert finds the note instead of creating another.
    if (!(await stamp(p, id))) continue;
    setPath(id, p);
    staged.push([p, id]);
  }
  const ids = new Set([...Object.keys(data.notes), ...remote.keys(), ...loc.keys()]);
  for (const id of [...ids].sort()) await syncNote(id);
  for (const [p, id] of staged) await insertLocal(p, id);

  // A notice only for notes newly held, so a bulk delete the user has not decided on does not nag on every run.
  if (idPaths !== null) {
    const before = new Set(data.heldDeletes ?? []);
    if ([...heldNow].some((id) => !before.has(id))) {
      const nbIds = new Set([...heldNow].map((id) => data.notes[id]!.notebookId));
      if (nbIds.size === 1) tell('noticeMassDelete', { folder: nbFolder([...nbIds][0]!), count: String(heldNow.size) });
      else tell('noticeMassDeleteMany', { count: String(heldNow.size) });
    }
    if (heldNow.size > 0) data.heldDeletes = [...heldNow]; else delete data.heldDeletes;
    // Only the ids this run read: the user may have confirmed more while it was in flight.
    const unspent = data.confirmedDeletes?.filter((id) => !confirmed.has(id));
    if (unspent?.length) data.confirmedDeletes = unspent; else delete data.confirmedDeletes;
  }

  // Notes whose links did not all land last time (or just now): write them again from the last synced text.
  for (const [id, S] of Object.entries(data.notes)) {
    if (!S.linksPending || S.trashed || linkFailed.has(id) || !canWrite(S.notebookId)) continue;
    if (await linkTasks(id, '', (await bases.get(id)) ?? '')) delete S.linksPending;
  }

  // Files written before their link targets existed get their wiki links now.
  for (const [id, { content, text: was }] of written) {
    const p = pathOf.get(id);
    if (p === undefined || idsIn(content, 'note').size === 0) continue;
    const text = withDoitId(toVault(content, ctxFor(p)), id);
    if (was !== text) await vault.writeIf(p, was, text);
  }
}

export async function runSync(deps: SyncDeps): Promise<SyncReport> {
  const { selection, data } = deps;
  const report: SyncReport = { pulled: 0, pushed: 0, conflicts: 0 };
  // Nothing synced, so nothing counts as synced in the previous run (the delete guard, the full fetch of a returning branch).
  if (selection.pairs.length === 0) { data.syncedNotebooks = []; return report; }

  // A folder renamed in Obsidian while the run is in flight (the plugin rebases the selection and the state) must reach the tree
  // and the plan this run holds too, or it writes the old paths back and reads its own rename as a move to undo or upload.
  // shortcut: a rename during the note stage (after the folder pass) leaves the folder maps of this run on the old paths, so it can fail once with a missing path and the next run heals it; stop the run cleanly (mark it stale, skip the rest) if that shows up.
  let c: Ctx | undefined;
  const stop = followRebases(data, (from, to) => {
    // The plugin replaces its selection object when the user applies one, so the rebase may have reached another object than this run reads.
    Object.assign(selection, renameFolder(selection, from, to));
    const live = deps.liveSelection?.();
    if (live && live !== selection) Object.assign(live, renameFolder(live, from, to));
    if (!c) return;
    for (const n of c.tree) { n.folder = rebase(n.folder, from, to); n.rootFolder = rebase(n.rootFolder, from, to); n.parentFolder = rebase(n.parentFolder, from, to); }
    c.plan = planSelection(selection, c.notebooks, data);
  });
  try {
    c = await openRun(deps, report);
    const rem = await fetchRemote(c);
    const folders = await syncFolders(c);
    const scan = await scanLocal(c, folders.folderNb);
    await syncNotes(c, rem, folders, scan);

    if (rem.last) data.cursor = rem.last;
    data.syncedNotebooks = [...c.treeIds];
    data.lastSync = deps.now().toISOString();
  } finally { stop(); }
  return report;
}
