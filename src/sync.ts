import { ApiError, type Cursor, type DoitApi, type Membership, type RemoteNote, type RemoteNotebook, type Role } from './api';
import type { BaseStore } from './bases';
import { diff3Merge, hasEdits } from './diff3';
import { sanitizeFileName, uniqueName } from './fileNames';
import { isCutInId, readDoitId, stripDoitId, withDoitId, withoutProperties } from './frontmatter';
import { copyMark, noteConflictId, noteReidId, noteTaskId, textHash, uuidv7 } from './ids';
import { codePoints, NAME_MAX, NOTE_CONTENT_MAX, NOTE_TITLE_MAX, NOTEBOOK_MAX_DEPTH, storable } from './limits';
import { type LinkContext, idsIn, linkedByName, linkedByOldName, linkedByPath, linkedForgotten, taskLabels, toDoit, toVault } from './links';
import { maxKey, orderKeyAfter } from './orderKey';
import { basename, byDepthThenName, dirname, isDerivedName, isUnder, join, lower, rebase, stem, vaultForm } from './paths';
import type { Key } from './i18n';
import { liveChildren, liveIds, visibleParent } from './roots';
import { coversFolder, dropPairs, renameFolder, type Selection } from './selection';
import { folderGone, isKeptMove, lastOf, renameFolderInState, renameKept, unsettled, type NotebookState, type NoteState, type SyncData } from './state';
import { checkTakenOver } from './takeover';
import { depthOf, heightOf, planSelection, type Plan, type TreeNode } from './tree';
import { guarded, VaultError, type VaultPort } from './vault';

export interface Notice { key: Key; params?: Record<string, string> }
export interface SyncDeps {
  api: DoitApi; vault: VaultPort; bases: BaseStore; selection: Selection; data: SyncData;
  /** The plugin's current selection, which replaces [selection] when the user applies one mid-run: the run's own folder rebases must reach it too. */
  liveSelection?: () => Selection;
  now: () => Date; random: (n: number) => Uint8Array; notify: (n: Notice) => void;
  /** Saves the sync data now; called before a notebook insert so a crash cannot forget the id it used. */
  persist?: () => Promise<void>;
  /** True once the plugin instance is unloaded: the run ends at its next step, as an interrupted run does. */
  stopped?: () => boolean;
}
export interface SyncReport { pulled: number; pushed: number; conflicts: number }

/** The run ended early because its plugin instance was unloaded (a reload or an update). */
export class RunStopped extends Error {}
/** The user renamed or moved a folder during the pass, so the paths it read are old: it ends at a safe point and starts over. */
class FolderMoved extends Error {}
/** Someone who renames folders without end must not keep one run going for ever; each rename asks for another run anyway. */
const MAX_PASSES = 5;
const checkStopped = (deps: SyncDeps): void => { if (deps.stopped?.()) throw new RunStopped('the plugin was unloaded'); };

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
/**
 * How long a file in another notebook's folder waits for the device where the user may have moved it: it uploads seconds after the move.
 * As long waits the delete of a note after this device gave a copy of it an id: another one may have taken that copy for the note's file.
 */
const MOVE_WAIT_MS = 2 * 60_000;
/** In how many ms the first of the files and deletes that wait has waited long enough, if one still does. */
export function waitLeft({ notes, sharedVault }: SyncData, now: number): number | null {
  const left = Object.values(notes).flatMap((n) => [n.unsure?.since, sharedVault && n.copiedAt]).flatMap((at) => (at && Math.abs(now - at) < MOVE_WAIT_MS ? [at + MOVE_WAIT_MS - now] : []));
  return left.length > 0 ? Math.min(...left) : null;
}
/** One notice each for a single file; a device that is behind can bring many at once, and those get one with their count. */
const MOVE_NOTICES: Partial<Record<Key, Key>> = { noticeMoveUnclear: 'noticeMovesUnclear', noticeMoveStays: 'noticeMovesStay' };

type Srv = Pick<RemoteNote, 'title' | 'content' | 'notebook_id' | 'version' | 'updated_at'>;
type NotePatch = Parameters<DoitApi['patchNote']>[2];

export const roleOf = (nb: RemoteNotebook, me: string, memberships: Membership[]): Role =>
  nb.owner_id === me ? 'owner' : memberships.find((m) => m.notebook_id === nb.id && m.user_id === me)?.role ?? 'viewer';

const cap = (s: string, n: number) => Array.from(s).slice(0, n).join('');

/** The server no longer shows the row (purged or hidden): stop tracking it, never retry. */
const markMissing = (S: NoteState): void => { S.trashed = true; S.missing = true; };

/** The folder renames the user made during this pass of a run. */
interface Moves {
  /** [path], read earlier in this pass, as it is now. */
  at: (path: string) => string;
  any: () => boolean;
  /** Ends the pass when there was one. Only called where nothing is half done: a server answer is always recorded first. */
  check: () => void;
  /** A folder move of the plugin itself, whose rename event is not the user's. */
  own: (from: string, to: string) => void;
}

/** What every stage of a run shares. */
interface Ctx {
  moves: Moves;
  deps: SyncDeps;
  report: SyncReport;
  me: string;
  writable: boolean;
  notebooks: RemoteNotebook[];
  memberships: Membership[];
  byId: Map<string, RemoteNotebook>;
  /** Re-planned once the folder pass has applied renames and moves. */
  plan: Plan;
  tree: TreeNode[];
  treeIds: Set<string>;
  rnd: () => number;
  newId: () => string;
  tell: (key: Key, params?: Record<string, string>) => void;
  canWrite: (nbId: string) => boolean;
  /** Whether other people may read the notebook. */
  isShared: (nbId: string) => boolean;
  /** Whether the notebook's folder is only a guess, while other people read the notebook: nothing new goes from it to do-it until the user confirms it. */
  isUnsure: (nbId: string) => boolean;
  denied: (path: string) => void;
  nbFolder: (id: string) => string;
  /** Creates the missing folders and answers the path as the vault spells it (an existing folder may differ only by case). */
  ensureFolder: (folder: string) => Promise<string>;
  /** Case-insensitive view of every path in use, since Windows and macOS file systems ignore case but the vault index does not. */
  taken: (path: string) => boolean;
  reserve: (path: string) => void;
  release: (path: string) => void;
  refreshUsed: () => void;
  /** Runs the work on one file or note; false when the vault refused a file it needs, which then waits while the rest syncs. */
  attempt: (work: () => Promise<unknown>) => Promise<boolean>;
  /** The files refused in this run. */
  failed: Set<string>;
}

interface Remote {
  remote: Map<string, RemoteNote>;
  ingest: (rows: RemoteNote[], all?: boolean) => void;
  last: Cursor | null;
  taskTitles: Record<string, string>;
  linkedTitles: Map<string, string>;
}

interface Folders {
  folderNb: Map<string, string>;
  freshNotebooks: Set<string>;
  /** The folder of each notebook when the run began. */
  foldersBefore: Map<string, string>;
}

interface Scan {
  texts: Map<string, string>;
  loc: Map<string, string>;
  brandNew: string[];
  /** Notes with a file that are left out of this run, since which of their files is theirs is not known yet. */
  held: Set<string>;
  /** Files that could not be read or given their id: what became of their notes is unknown, so those wait. */
  blocked: Set<string>;
  /** Writes the id into the file; false when the file changed since the scan (nothing written). With [fresh], into the text it holds now. */
  stamp: (p: string, id: string, fresh?: boolean) => Promise<boolean>;
  /** Vault-wide ids, or null while the metadata cache is incomplete. */
  known: Map<string, string> | null;
  /** Lower-cased paths of the same-text copies the last run knew. */
  wasCopy: Set<string>;
  /** Every note's `movedTo` before the files were read: another one by now is a move this run did not see. */
  movedTo: Map<string, string | undefined>;
  /** Notes with more than one file in the synced folders. */
  copied: Set<string>;
}

type Follow = (from: string, to: string, byUser: boolean) => void;
const runFollowers = new WeakMap<SyncData, Set<Follow>>();

/** Calls [follow] on every rebase of [data] until the returned stop: a running sync holds folders (its tree) the rebase cannot reach. */
function followRebases(data: SyncData, follow: Follow): () => void {
  const set = runFollowers.get(data) ?? new Set();
  runFollowers.set(data, set);
  set.add(follow);
  return () => { set.delete(follow); };
}

/** The place [at], or the next free one by its side, for a notebook called [name]. */
function freeFolder(at: string, name: string, taken: (path: string) => boolean): string {
  // From the notebook's name, or `Home (1) (1)` would read as a rename of the notebook Home.
  const own = sanitizeFileName(name);
  return join(dirname(at), uniqueName(isDerivedName(basename(at), own) ? own : basename(at), (n) => taken(join(dirname(at), n))));
}

/**
 * A folder rename or move followed in the selection (in place), in the sync state and in a running sync's tree and selection.
 * A notebook whose folder is gone still claims its name: when a folder comes to that name, it gets a free one first, or two notebooks would
 * claim one folder and the notes of one could go to the other. [exists] keeps a folder that is there (on Linux, one that differs only by case).
 * [clashes]: whether a folder is there in any case, which is no free name.
 * [found]: no event told of the move, only the notes in [to]. A folder below it is then a guess, which gives way to a notebook that has that place.
 */
function applyRebase(selection: Selection, data: SyncData, from: string, to: string, exists: (path: string) => boolean, { byUser = false, found = false, clashes = exists } = {}): void {
  const entries = Object.values(data.notebooks);
  const moving = entries.filter((e) => isUnder(e.folder, from)).sort((x, y) => byDepthThenName(x.folder, y.folder));
  const giveWay = (at: string, e?: NotebookState) => {
    const holder = entries.find((h) => lower(h.folder) === lower(at) && !isUnder(h.folder, from) && (h.folder === at || !exists(h.folder)));
    if (!holder) return;
    const loser = e && found ? e : holder;
    const used = new Set([...entries.flatMap((x) => [x.folder, rebase(x.folder, from, to)]), ...selection.pairs.map((p) => p.folder), ...selection.excludedFolders, from, to].map(lower));
    applyRebase(selection, data, loser.folder, freeFolder(at, loser.name, (p) => used.has(lower(p)) || clashes(p)), exists, { clashes });
  };
  if (moving.length > 0) giveWay(to);
  for (const e of moving) if (e.folder !== from && isUnder(e.folder, from)) giveWay(rebase(e.folder, from, to), e);
  Object.assign(selection, renameFolder(selection, from, to));
  renameFolderInState(data, from, to);
  for (const follow of runFollowers.get(data) ?? []) follow(from, to, byUser);
}

/** Whether [vault] has the folder [path] in any case, since Windows and macOS take the two for one. */
export const hasFolder = (vault: Pick<VaultPort, 'folders'>, path: string): boolean => vault.folders().some((f) => lower(f) === lower(path));

/** [applyRebase] for a rename event of the vault: a run in flight starts over on the new paths. */
export function rebaseFolder(selection: Selection, data: SyncData, from: string, to: string, exists: (path: string) => boolean = () => false, clashes = exists): void {
  // Obsidian tells of the folder first, then of each one in it, which the state has at its new place by then: those moved along.
  const along = dirname(from) !== '' && !exists(dirname(from));
  if (!along && lower(from) !== lower(to)) folderGone(data, to); // the vault puts no folder on one that is there
  applyRebase(selection, data, from, to, exists, { byUser: true, clashes });
  if (!along && dirname(from) !== dirname(to)) for (const s of Object.values(data.notebooks)) if (s.folder === to) s.dragged = true;
}

/**
 * The stale copies [folder] (lower-cased) holds, once the notes of [restarted] get new files elsewhere. A note's only file is none: the
 * user moved it there. A file that cannot be read may be one, so it does not count either.
 */
async function staleIn({ vault, data }: SyncDeps, folder: string, restarted: ReadonlySet<string> = new Set()): Promise<string[]> {
  const cached = vault.doitIds();
  const idAt = async (p: string) => cached?.get(p) ?? vault.read(p).then(readDoitId, () => undefined);
  const stale: string[] = [];
  for (const p of vault.markdownFiles()) {
    if (!isUnder(lower(p), folder)) continue;
    const id = await idAt(p);
    if (id === undefined) continue;
    const S = id === null ? undefined : data.notes[id];
    if (S && !S.trashed && !restarted.has(S.notebookId) && S.path !== p) {
      const there = vault.exists(S.path) ? await idAt(S.path) : undefined;
      if (there !== id && (there === undefined || there !== S.carries)) continue;
    }
    stale.push(lower(p));
  }
  return stale;
}

/** Retires [folder] and remembers the [stale] copies it holds now. */
function retire({ data }: SyncDeps, retired: string[], folder: string, stale: string[]): void {
  retired.push(folder);
  data.retiredFiles = [...(data.retiredFiles ?? []), ...stale];
}

/** Whether [text], at [path], is a file this plugin was creating when it was cut, and holds nothing of the user's. */
const isCut = (data: SyncData, path: string, text: string): boolean => readDoitId(text) === null && (isCutInId(text) || data.halfMade?.[path]?.startsWith(text) === true);

/** Whether [text] is what [was] says: a text or its hash (see `NoteState.copies`). */
const hasText = async (was: string, text: string): Promise<boolean> => was === text || was === await textHash(text);

/** A retired folder stops being one only once it is gone from the vault. */
async function liftRetired(deps: SyncDeps, moves: Moves): Promise<void> {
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
      moves.check();
      // A stale copy sits next to its live file; a file moved into a new folder has left its tracked path. A file the user
      // moved into the retired folder before it was renamed is tracked there: its tracked path, rebased onto the new name, is in the folder.
      const stale = (id: string | null) => {
        if (id === null || !tracked.has(id)) return false;
        const t = lower(tracked.get(id)!);
        if (!isUnder(t, k) && vault.exists(tracked.get(id)!)) return true;
        return goneRetired.some((r) => isUnder(t, r) && inside.some((q) => lower(q) === rebase(t, r, k)));
      };
      if (!ids.every(stale)) continue;
      const copies = await staleIn(deps, k);
      moves.check();
      retire(deps, retired, k, copies);
      gone--;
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
async function adoptVaultSpelling({ vault, selection, data }: SyncDeps, moves: Moves): Promise<void> {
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
      // Stored before names took the vault's form (a pair typed with a no-break space): the vault holds the normalized one.
      if (vaultForm(folder) !== folder) { hit = [folder, vaultForm(folder)]; break; }
      hit = await respelled(folder);
      moves.check();
      if (hit) break;
    }
    if (!hit) return;
    applyRebase(selection, data, hit[0], hit[1], (p) => vault.exists(p));
  }
}

function pathsById(ids: Iterable<[path: string, id: string]>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [p, id] of ids) { const l = out.get(id); if (l) l.push(p); else out.set(id, [p]); }
  return out;
}

/**
 * The new files whose upload was cut after their id was written into them (see `SyncData.pendingNotes`): answers the ids do-it
 * does not have, which count as no id. For one it has in the Trash the upload did arrive: it gets the state the answer would
 * have given it, so its file is treated as that of any note trashed in do-it.
 */
async function unsentNotes({ api, vault, bases, selection, data }: SyncDeps, moves: Moves): Promise<Set<string>> {
  const pending = data.pendingNotes ?? {};
  for (const id of Object.keys(pending)) if (data.notes[id]) delete pending[id];
  const ids = Object.keys(pending);
  if (ids.length === 0) { delete data.pendingNotes; return new Set(); }
  const rows = new Map((await api.notesByIds(ids)).map((r) => [r.id, r]));
  // Once: it goes through the whole vault, and a first upload that was cut leaves thousands of ids.
  const cached = vault.doitIds();
  const filesOf = pathsById(cached ?? []);
  for (const id of ids) {
    const R = rows.get(id);
    const files = [...(filesOf.get(id) ?? [])];
    const at = pending[id]!;
    if (!files.includes(at) && vault.exists(at)) {
      // Obsidian may not have read the id written a moment ago. A file that cannot be read now is looked at in the next run.
      const text = await vault.read(at).catch(() => null);
      moves.check();
      if (text === null) continue;
      if (readDoitId(text) === id) files.unshift(at);
    }
    if (files.length === 0) { if (cached !== null) delete pending[id]; continue; }
    if (!R?.deleted_at) continue;
    const covered = files.filter((p) => coversFolder(selection, dirname(p)));
    const path = covered.includes(at) ? at : covered[0];
    if (path === undefined) continue;
    await bases.set(id, R.content);
    // Below any version, and read by id, so this run applies the row.
    data.notes[id] = { path: moves.at(path), baseCapturedAt: R.updated_at, title: R.title, version: 0, notebookId: R.notebook_id, trashed: false };
    data.unappliedRows = [...new Set([...(data.unappliedRows ?? []), id])];
    delete pending[id];
  }
  return new Set(ids.filter((id) => !rows.has(id)));
}

/** Notes of [id] the run still has to trash: only a notebook that synced last time has them trashed (an unticked one never does). */
const awaitsTrash = (data: SyncData, id: string): boolean =>
  Object.entries(data.notes).some(([nid, n]) => n.notebookId === id && !n.trashed && (data.syncedNotebooks.includes(id) || data.unappliedRows?.includes(nid) === true));

/**
 * A notebook deleted in do-it keeps its state, and so its folder stays claimed (nothing under it syncs). The claim ends when
 * - a notebook the plan puts there has no state yet (the app made a new one with that name, or another device did from files
 *   this one does not hold yet), even before the old notes are trashed: otherwise it would be given `Work (1)` here and the
 *   other device would follow, notebook after notebook; or
 * - the notebook's notes are trashed and its folder is gone, or holds, anywhere under it, a file the user wrote or moved there:
 *   one with no id, or one of [unsent] (and a text that can be uploaded), or with the id of a note tracked in a ticked notebook. Any other id (one of
 *   its own notes, a deleted or elsewhere-kept note, one this account does not see) starts nothing: when it is unclear, nothing
 *   is created in do-it.
 * Nothing unticked is ever let go: not an unticked notebook, not a folder under an unticked folder or notebook, and no file
 * there counts. An untouched leftover keeps the claim, or it would come back as a new notebook; a restore later gets a free name.
 * Only a row read as deleted counts: one missing from the list may only be hidden.
 */
async function releaseDeletedNotebooks({ vault, selection, data }: SyncDeps, notebooks: RemoteNotebook[], byId: Map<string, RemoteNotebook>, unsent: Set<string>, moves: Moves): Promise<void> {
  const deleted = Object.keys(data.notebooks).filter((id) => byId.get(id)?.deleted_at);
  if (deleted.length === 0) return;
  const rest = Object.fromEntries(Object.entries(data.notebooks).filter(([id]) => !deleted.includes(id)));
  const first = planSelection(selection, notebooks, { ...data, notebooks: rest });
  const unticked = [...selection.excludedFolders, ...first.dropped.map((n) => n.folder),
    ...Object.entries(data.notebooks).filter(([id]) => selection.excludedNotebooks.includes(id)).map(([, e]) => e.folder)];
  const letGo = (id: string) => !selection.excludedNotebooks.includes(id) && !unticked.some((u) => isUnder(data.notebooks[id]!.folder, u));
  for (const node of first.tree) {
    if (data.notebooks[node.nb.id] !== undefined) continue;
    for (const id of deleted) if (data.notebooks[id] && lower(data.notebooks[id].folder) === lower(node.folder) && letGo(id)) delete data.notebooks[id];
  }

  const eligible = deleted.filter((id) => data.notebooks[id] !== undefined && !awaitsTrash(data, id) && letGo(id));
  const gone = new Set(eligible.filter((id) => !vault.exists(data.notebooks[id]!.folder)));
  // Files that count, per notebook: the whole subtree, but not what another notebook's folder or an unticked folder holds.
  const entries = Object.entries(data.notebooks);
  const used = new Set<string>();
  for (const id of eligible) {
    if (gone.has(id)) continue;
    const folder = data.notebooks[id]!.folder;
    for (const p of vault.markdownFiles()) {
      if (!isUnder(p, folder) || unticked.some((u) => isUnder(p, u)) || entries.some(([other, e]) => other !== id && e.folder !== folder && isUnder(e.folder, folder) && isUnder(dirname(p), e.folder))) continue;
      const text = await vault.read(p);
      moves.check();
      if (isCut(data, p, text)) continue;
      const fid = readDoitId(text);
      const owner = fid === null ? undefined : data.notes[fid]?.notebookId;
      if (fid === null || unsent.has(fid) ? storable(text) : owner !== undefined && owner !== id && first.notebookTicked(owner)) { used.add(id); break; }
    }
  }
  // A deleted notebook above one that is in use goes too, or the folder in use would stay under a claimed one.
  for (let grew = true; grew;) {
    grew = false;
    for (const id of eligible) {
      if (used.has(id) || gone.has(id) || data.notebooks[id] === undefined) continue;
      const folder = data.notebooks[id].folder;
      if ([...used].some((d) => d !== id && isUnder(data.notebooks[d]!.folder, folder))) { used.add(id); grew = true; }
    }
  }
  for (const id of [...gone, ...used]) delete data.notebooks[id];
}

/** Grant, notebooks, the tree this selection syncs. */
async function openRun(deps: SyncDeps, report: SyncReport, moves: Moves, told: Set<string>): Promise<Ctx> {
  await adoptVaultSpelling(deps, moves);
  const { api, vault, bases, selection, data } = deps;
  const me = api.userId();
  const rnd = () => { const b = deps.random(4); return ((b[0]! << 24 | b[1]! << 16 | b[2]! << 8 | b[3]!) >>> 0) / 2 ** 32; };
  const newId = () => uuidv7(deps.now().getTime(), deps.random);
  let held: [Key, Record<string, string>?][] | null = null;
  const tell = (key: Key, params?: Record<string, string>) => {
    if (held) { held.push([key, params]); return; }
    const k = key + JSON.stringify(params ?? {});
    if (!told.has(k)) { told.add(k); deps.notify({ key, params }); }
  };

  const failed = new Set<string>();
  const failedBefore = new Set(data.failedFiles);
  const attempt = async (work: () => Promise<unknown>): Promise<boolean> => {
    const notices: [Key, Record<string, string>?][] = (held = []);
    let refused: VaultError | null = null;
    try { await work(); } catch (e) {
      if (!(e instanceof VaultError)) throw e;
      refused = e;
      if (!e.vanished) failed.add(e.path);
    } finally {
      held = null;
      // A file that still fails had its notices the first time.
      if (refused === null || !failedBefore.has(refused.path)) for (const n of notices) tell(...n);
    }
    return refused === null;
  };

  const writable = await api.grantWritable();
  const notebooks = await api.listNotebooks();
  const memberships = await api.listMemberships(notebooks.map((n) => n.id));
  const byId = new Map(notebooks.map((n) => [n.id, n]));
  await releaseDeletedNotebooks(deps, notebooks, byId, await unsentNotes(deps, moves), moves);
  let plan = planSelection(selection, notebooks, data);
  // An unticked notebook's folder is also unticked as a folder, while the notebook is live: should it be deleted in do-it, nothing
  // under that folder is then taken for a new notebook (the folder is not known to the state of a notebook that never synced).
  const live = deps.liveSelection?.();
  for (const n of plan.dropped) {
    if (!selection.excludedNotebooks.includes(n.nb.id) || !vault.exists(n.folder) || selection.excludedFolders.some((e) => isUnder(n.folder, e))) continue;
    // A ticked notebook of the same name and place shares this folder when this device has no state for either: it must keep syncing.
    if (plan.tree.some((t) => t.parentFolder === n.parentFolder && lower(sanitizeFileName(t.nb.name)) === lower(sanitizeFileName(n.nb.name)))) continue;
    for (const sel of live && live !== selection ? [selection, live] : [selection]) sel.excludedFolders.push(n.folder);
  }
  // A notebook the selection now puts somewhere else (ticked again into another folder, placed differently, or a sub-notebook
  // folder moved out of the tree) starts over at the new place. Its old folder keeps its files and is retired: never read as a
  // new notebook, and never taken over again, which would merge its stale copies.
  if (plan.restarted.size > 0) {
    const live = new Set(vault.folders().map(lower));
    const stale = new Map<string, string[]>();
    for (const id of plan.restarted) {
      const old = data.notebooks[id]?.folder;
      if (old !== undefined && live.has(lower(old))) stale.set(id, await staleIn(deps, lower(old), plan.restarted));
    }
    moves.check();
    const retired = data.retiredFolders ?? [];
    for (const [id, copies] of stale) {
      const old = data.notebooks[id]!.folder;
      if (retired.some((r) => isUnder(lower(old), r))) continue;
      retire(deps, retired, lower(old), copies);
      if (coversFolder(selection, old)) tell('noticeFolderRetired', { folder: old });
    }
    if (retired.length > 0) data.retiredFolders = retired;
    for (const id of plan.restarted) delete data.notebooks[id];
    for (const [id, n] of Object.entries(data.notes)) if (plan.restarted.has(n.notebookId)) { delete data.notes[id]; await bases.remove(id); }
    data.syncedNotebooks = data.syncedNotebooks.filter((id) => !plan.restarted.has(id));
  }
  await liftRetired(deps, moves);
  plan = planSelection(selection, notebooks, data);
  for (const folder of plan.blocked) tell('noticeFolderUnavailable', { folder });
  // A pair folder that vanished while notes are tracked in it (renamed behind the plugin's back, or removed) stops its
  // branch for this run: its files are missing, which must not read as deletes. A note tracked elsewhere says nothing about it:
  // its notebook may only have been moved into this pair in do-it. Any case counts, since the pair may not have the vault's spelling yet.
  const lostFolders = selection.pairs.map((p) => p.folder).filter((folder) => {
    if (vault.exists(folder)) return false;
    const branch = new Set(plan.tree.filter((n) => n.rootFolder === folder).map((n) => n.nb.id));
    return Object.values(data.notes).some((s) => branch.has(s.notebookId) && isUnder(lower(s.path), lower(folder)));
  });
  for (const folder of lostFolders) tell('noticeSyncedFolderMissing', { folder });
  const tree = plan.tree.filter((n) => !lostFolders.includes(n.rootFolder));
  const treeIds = new Set(tree.map((n) => n.nb.id));
  const canWrite = (nbId: string) => {
    const nb = byId.get(nbId);
    return writable && nb !== undefined && roleOf(nb, me, memberships) !== 'viewer';
  };
  const isShared = (nbId: string) => byId.get(nbId)?.owner_id !== me || memberships.some((m) => m.notebook_id === nbId && m.user_id !== me);
  const isUnsure = (nbId: string) => data.notebooks[nbId]?.guess === true && isShared(nbId);
  const denied = (path: string) => tell(writable ? 'noticeNotUploadedViewer' : 'noticeNotUploadedReadOnly', { file: basename(path) });
  const nbFolder = (id: string) => data.notebooks[id]!.folder;
  const used = new Set<string>();
  const refreshUsed = () => { used.clear(); for (const p of [...vault.folders(), ...vault.markdownFiles()]) used.add(lower(p)); };
  refreshUsed();
  const taken = (path: string) => vault.exists(path) || used.has(lower(path));
  const reserve = (path: string) => {
    used.add(lower(path));
    // The path was free, so a `⚠` file that was there is gone: what comes there now holds another text.
    for (const n of Object.values(data.notes)) if (n.kept && lower(n.kept.path) === lower(path)) delete n.kept;
  };
  const release = (path: string) => { used.delete(lower(path)); };
  const ensureFolder = async (folder: string) => {
    let cur = '';
    // After a rename the path may be the old one, and would be made a second time.
    const current = () => { if (moves.any()) throw new VaultError(folder, true, 'a folder was renamed meanwhile'); };
    for (const part of folder.split('/')) {
      current();
      cur = join(cur, part);
      if (vault.exists(cur)) continue;
      const cased = await caseVariant(vault, cur);
      current();
      if (cased !== null) { cur = cased; continue; }
      // A name only reserved this run is not in the vault yet; a case variant the file system does not resolve (Linux) is another folder.
      if (!taken(cur) || vault.folders().some((f) => lower(f) === lower(cur))) { await vault.createFolder(cur); reserve(cur); }
    }
    current();
    return cur;
  };
  return { moves, deps, report, me, writable, notebooks, memberships, byId, plan, tree, treeIds, rnd, newId, tell, canWrite, isShared, isUnsure, denied, nbFolder, ensureFolder, taken, reserve, release, refreshUsed, attempt, failed };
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
  // Below any version, so the row is not taken for one this device already applied.
  for (const [id, s] of Object.entries(data.notes)) if (unsettled(s)) { s.version = 0; data.unappliedRows = [...new Set([...(data.unappliedRows ?? []), id])]; }
  // Rows an earlier run fetched but could not apply (the file was away, a delete was held, the vault refused a new file...) are past the cursor now.
  const unapplied = (data.unappliedRows ?? []).filter((id) => !remote.has(id));
  if (unapplied.length > 0) ingest(await api.notesByIds(unapplied), true);
  for (const [id, r] of remote) {
    const s = data.notes[id];
    // A row deleted for good and made again with the same id counts its versions from the start.
    if (s?.version === r.version && (s.baseCapturedAt === r.updated_at || (s.trashed && r.deleted_at !== null))) remote.delete(id);
  }
  const taskIds = new Set<string>();
  for (const r of remote.values()) if (r.deleted_at === null && !r.is_template) for (const t of idsIn(r.content, 'task')) taskIds.add(t);
  const taskTitles = taskIds.size > 0 ? await api.taskTitles([...taskIds]) : {};
  // Links to notes outside the synced set carry the title, so read the ones we have not fetched.
  const linked = new Set<string>();
  for (const r of remote.values()) if (r.deleted_at === null && !r.is_template) for (const n of idsIn(r.content, 'note')) if (!remote.has(n) && data.notes[n] === undefined) linked.add(n);
  const linkedTitles = new Map((linked.size > 0 ? await api.notesByIds([...linked]) : []).map((n) => [n.id, n.title]));
  return { remote, ingest, last, taskTitles, linkedTitles };
}

/**
 * States of notebooks other people read whose folder a run has looked at since the plugin was loaded. Obsidian tells of what happens to it from then on,
 * not of what happened while the plugin was not loaded: the state is a new object at every load.
 */
const watched = new WeakSet<NotebookState>();

/** A folder's name without the numbers that tell it from others of its name. */
const unnumbered = (name: string): string => lower(name).replace(/( \([1-9]\d{0,2}\))+$/, '');

/** Notebooks <-> folders: remote renames and moves, local ones, and notebooks for new local folders. */
async function syncFolders(c: Ctx, rem: Remote): Promise<Folders> {
  const { moves, deps, report, me, writable, notebooks, byId, tree, treeIds, rnd, newId, tell, isShared, nbFolder, ensureFolder, taken, refreshUsed } = c;
  const { api, vault, selection, data } = deps;
  const folderNb = new Map<string, string>();
  const live = liveIds(notebooks);
  const children = liveChildren(notebooks);
  const freshNotebooks = new Set<string>();
  const folderTaken = (p: string, self: string) =>
    Object.entries(data.notebooks).some(([id, s]) => id !== self && lower(s.folder) === lower(p)) ||
    (taken(p) && lower(p) !== lower(data.notebooks[self]?.folder ?? '\0'));
  // A folder the vault refuses to move waits, with one notice per folder until it moves; the caller then leaves its state alone,
  // so the next run tries again and the folder is never read as the user's own move.
  const failedBefore = new Set(data.failedMoves ?? []);
  const failedNow = new Set<string>();
  const moveFolder = async (id: string, to: string): Promise<boolean> => {
    let from = nbFolder(id);
    if (from === to) return true;
    let moved = true;
    moves.own(from, to);
    try {
      // The notebook it goes under may still have its folder in here (the user moved that one into a folder that does not sync).
      if (isUnder(to, from)) throw new Error('a folder cannot go into itself');
      if (vault.exists(from)) { await ensureFolder(dirname(to)); await vault.rename(from, to); refreshUsed(); }
    } catch { moved = false; }
    // The user may have renamed a folder above it, or this one, meanwhile.
    [from, to] = [moves.at(from), moves.at(to)];
    if (!moved) {
      // A vault that moved the folder and then threw has moved it.
      if (vault.exists(from) || !vault.exists(to)) {
        moves.check();
        failedNow.add(from);
        if (!failedBefore.has(from)) tell('noticeFolderMoveFailed', { folder: from });
        return false;
      }
      refreshUsed();
    }
    applyRebase(selection, data, from, to, (p) => vault.exists(p), { clashes: (p) => hasFolder(vault, p) });
    filesMoved();
    delete data.notebooks[id]!.dragged; // Obsidian told of this move too
    return true;
  };
  const entryHolds = (p: string, self: string) => Object.entries(data.notebooks).some(([id, e]) => id !== self && lower(e.folder) === lower(p));
  const uniqueFolder = (id: string, parent: string, name: string) =>
    join(parent, uniqueName(sanitizeFileName(name), (n) => folderTaken(join(parent, n), id)));
  // A move keeps the folder's name unless another folder already has it there (do-it allows two notebooks with one name).
  const keepOrUnique = (id: string, parent: string, base: string, name: string) =>
    folderTaken(join(parent, base), id) ? uniqueFolder(id, parent, name) : join(parent, base);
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
  // Which note each file is. While Obsidian has not read every file yet, the files tell, once per run; one that cannot be read counts as none.
  let fileIds: Map<string, string> | null = null;
  const idsByFile = async (): Promise<Map<string, string>> => {
    fileIds ??= vault.doitIds();
    if (fileIds) return fileIds;
    fileIds = new Map();
    for (const p of vault.markdownFiles()) {
      const nid = readDoitId(await vault.cachedRead(p).catch(() => ''));
      if (nid !== null) fileIds.set(p, nid);
    }
    return fileIds;
  };
  // A folder can move with hundreds below it, and each asks for its own (#2889): the notes are gone through again only once a path of theirs
  // changed, the files only once one of them moved.
  let hadNotes: Set<string> | null = null;
  let stillThere: Partial<Record<'all' | 'stayed', { notes: Set<string>; folders: Set<string> }>> = {};
  let filesIn: Map<string, string[]> | null = null;
  let idsIn = new Map<string, string[]>();
  const pathsChanged = () => { hadNotes = null; stillThere = {}; };
  const filesMoved = () => { pathsChanged(); filesIn = null; idsIn = new Map(); };
  const inFolder = (nbId: string, folder: string) => `${nbId} ${folder}`;
  /**
   * The notebooks with a live note right in a folder ([inFolder]), and the folders that hold both the path and a file of a live note, at any depth.
   * 'stayed': a note counts only in the folders that Obsidian did not see the user move it out of.
   */
  const liveNotes = (which: 'all' | 'stayed', ids: Map<string, string>) => stillThere[which] ??= (() => {
    const [notes, folders] = [new Set<string>(), new Set<string>()];
    const filesOf = pathsById(ids);
    for (const [id, n] of Object.entries(data.notes)) {
      if (n.trashed) continue;
      const folder = dirname(n.path);
      const counts = (top: string) => which === 'all' || isUnder(n.movedTo ?? n.path, top);
      if (counts(folder)) notes.add(inFolder(n.notebookId, folder));
      for (let top = folder; top !== ''; top = dirname(top)) if (counts(top) && filesOf.get(id)?.some((p) => isUnder(p, top))) folders.add(top);
    }
    return { notes, folders };
  })();
  /** [namesake]: only a folder with the same name, which may then hold other notes too. */
  const renamedFolderOf = async (id: string, lost: string, namesake = false): Promise<string | null> => {
    const sat = (n: string) => data.notes[n]?.notebookId === id && dirname(data.notes[n].path) === lost;
    // By a row read in this run: another device put the file there, and this one has not seen the note yet.
    const isIts = (n: string) => rem.remote.get(n)?.notebook_id === id && rem.remote.get(n)!.deleted_at === null;
    const isNew = (n: string) => data.notes[n] === undefined && isIts(n);
    // Only its notes can tell where it went: without any, no file needs to be read.
    hadNotes ??= new Set(Object.values(data.notes).map((n) => inFolder(n.notebookId, dirname(n.path))));
    if (!hadNotes.has(inFolder(id, lost)) && ![...rem.remote.keys()].some(isNew)) return null;
    // The folder of a notebook that was gone at the last run, or that has none of its notes left in or below it, may be the renamed one
    // under a name that got free. An empty folder that was there is not: the user moved the notes into it.
    // A note that Obsidian saw the user move out does not make the folder around it free for its namesake. Another folder renamed onto it is that one still.
    const live = liveNotes(namesake ? 'stayed' : 'all', await idsByFile());
    const vacated = (other: string, folder: string): boolean => {
      if (selection.pairs.some((p) => p.folder === folder)) return false;
      return data.notebooks[other]!.gone === true || (live.notes.has(inFolder(other, folder)) && !live.folders.has(folder));
    };
    const claimed = new Set(Object.entries(data.notebooks).filter(([other, s]) => other === id || !vacated(other, s.folder)).map(([, s]) => s.folder));
    const byFolder: [string, string[]][] = [];
    filesIn ??= pathsById(vault.markdownFiles().map((p) => [p, dirname(p)]));
    for (const [folder, paths] of filesIn) {
      if (claimed.has(folder) || !c.plan.folderTicked(folder)) continue;
      let ids = idsIn.get(folder);
      if (!ids) {
        ids = [];
        for (const p of paths) { const nid = readDoitId(await vault.read(p)); if (nid !== null) ids.push(nid); }
        idsIn.set(folder, ids);
      }
      byFolder.push([folder, ids]);
    }
    // A note moved into an unticked subfolder before the rename still has its old path directly in the vanished folder, so that
    // subfolder would qualify: one whose path ends like an unticked descendant's (relative to [lost]) is never the renamed folder.
    const below = [
      ...selection.excludedFolders,
      ...untickedNotebookFolders(),
    ].filter((e) => e !== lost && isUnder(e, lost)).map((e) => e.slice(lost.length + 1));
    // Moved in do-it to the notebook of that folder, or to one that has no folder here yet: another device moved the notes there, and
    // nothing was renamed.
    const movedTo = (n: string, folder: string) => {
      const to = rem.remote.get(n)?.notebook_id ?? id;
      return to !== id && (data.notebooks[to]?.folder ?? folder) === folder;
    };
    const hits = byFolder
      // Only notes that sat directly in the vanished folder reveal it, or new ones: one that moved into a subfolder would point at that subfolder.
      .filter(([folder, ids]) => ids.some((n) => isNew(n) || (sat(n) && !movedTo(n, folder))) && (namesake ? unnumbered(basename(folder)) === unnumbered(basename(lost)) : ids.every((n) => isIts(n) || (sat(n) && !movedTo(n, folder)))) && !below.some((r) => folder === r || folder.endsWith(`/${r}`)))
      .map(([folder]) => folder);
    // The user put it in there. Another one, with a copy or a note moved by hand, may be private.
    if (namesake) return hits.filter((folder) => isUnder(folder, lost)).sort(byDepthThenName)[0] ?? null;
    // Several qualify: a guess could pick a folder holding unticked files, so none is taken (the exclusion guard below takes over).
    return hits.length === 1 ? hits[0]! : null;
  };

  // A folder the vault cannot create (a name this platform refuses) keeps its notebook, and those under it, out of this run: the rest syncs.
  const skipped = new Set<string>();
  const failedFolders = new Set<string>();
  const skip = (id: string) => { skipped.add(id); treeIds.delete(id); };

  // By the names the notebooks had until now: a file this version or an older one left in a namesake's folder is no move once one of the two is renamed.
  const holders = new Map([...treeIds].flatMap((id) => (data.notebooks[id] ? [[data.notebooks[id].folder, id] as const] : [])));
  for (const n of Object.values(data.notes)) {
    const there = n.trashed ? undefined : holders.get(dirname(n.path));
    if (there && twins(data.notebooks, there, n.notebookId)) n.twin = there;
  }
  const foldersBefore = new Map(Object.entries(data.notebooks).map(([id, s]) => [id, s.folder]));
  for (const { nb } of tree) { const s = data.notebooks[nb.id]; if (s && s.name !== nb.name) s.oldNames = lastOf(s.oldNames, s.name); }
  const pathsBefore = new Map(Object.entries(data.notes).map(([id, n]) => [id, n.path]));
  const above = new Map(tree.map((n) => [n.nb.id, n.parentId]));
  const isBelow = (id: string, top: string): boolean => { for (let cur: string | null | undefined = id; cur; cur = above.get(cur)) if (cur === top) return true; return false; };
  /** Whether other people read the notebook or one below it. */
  const sharesBelow = (id: string) => tree.some((n) => isBelow(n.nb.id, id) && isShared(n.nb.id));
  /** How many of the notebook's notes have a file right in the folder, without one that the user moved. */
  const notesIn = async (id: string, folder: string) =>
    [...await idsByFile()].filter(([p, n]) => dirname(p) === folder && data.notes[n]?.movedTo === undefined && [rem.remote.get(n)?.notebook_id, data.notes[n]?.notebookId].includes(id)).length;
  /**
   * Whether [outer] has no file but in [folder], inside it, and those are only notes that do-it has in notebooks below that of [id], whose
   * folders they are not in. [outer] can then be the notebook's without a note coming to it or leaving it.
   */
  const holdsNothing = async (id: string, folder: string, outer: string): Promise<boolean> => {
    const ids = await idsByFile();
    return vault.markdownFiles().every((p) => {
      if (!isUnder(p, folder)) return !isUnder(p, outer);
      const n = ids.get(p) ?? '';
      const nbId = rem.remote.get(n)?.notebook_id ?? data.notes[n]?.notebookId;
      return nbId !== undefined && nbId !== id && isBelow(nbId, id) && data.notes[n]?.movedTo === undefined && data.notebooks[nbId]?.folder !== dirname(p);
    });
  };
  // The notebook's folder may be another one by now: it was gone, or the notes that were in it are all elsewhere. One that Obsidian saw go to
  // another folder, or come from there, says nothing, nor does a file of a note in the Trash, which can be a copy that came with another folder.
  for (const { nb, root } of tree) {
    const s = data.notebooks[nb.id];
    if (!s || root || s.guess || !isShared(nb.id) || !vault.exists(s.folder)) continue;
    const below = Object.entries(data.notes).flatMap(([id, n]) => (!n.trashed && !s.away?.includes(id) && isUnder(n.path, s.folder) && dirname(n.movedTo ?? n.path) === dirname(n.path) ? [[id, dirname(n.path)] as const] : []));
    // One further down tells less: the folder moved into a new one of its name has a folder at that path too.
    const direct = below.filter(([, folder]) => folder === s.folder);
    const sat = new Map(direct.length > 0 ? direct : below);
    const ids = [...await idsByFile()];
    const files = ids.filter(([, id]) => sat.has(id));
    // Another folder can have taken the place: notes of other notebooks are in it, and nobody saw them move there.
    const strange = ids.some(([p, id]) => {
      const n = data.notes[id];
      return isUnder(p, s.folder) && n !== undefined && (rem.remote.get(id)?.notebook_id ?? n.notebookId) !== nb.id && !isUnder(n.path, s.folder) && !(n.movedTo && isUnder(n.movedTo, s.folder)) && !s.away?.includes(id);
    });
    moves.check();
    // Its own notes in place outrank those signs. One further down does not: its folder can have moved along with the other one.
    // An empty folder tells nothing: with another notebook's folder missing since the last run, that one may have taken its name.
    const lost = Object.values(data.notebooks).some((o) => o !== s && !o.gone && !vault.exists(o.folder));
    const here = files.some(([p, id]) => dirname(p) === sat.get(id));
    if (s.gone) s.guess = true;
    else if (here && direct.length > 0) delete s.guess;
    else if ((files.length > 0 && !here) || strange || lost) s.guess = true;
    // With none of its notes right in it, nothing tells that the folder was not replaced while Obsidian was closed: a new file in it waits (#2890).
    else if (s.guess === undefined && !watched.has(s)) {
      const known = await idsByFile();
      if (vault.markdownFiles().some((p) => dirname(p) === s.folder && !data.notes[known.get(p) ?? ''] && !rem.remote.has(known.get(p) ?? ''))) s.guess = true;
    }
  }
  // Before any folder moves: a notebook whose name another one's folder took would move that folder along with a rename made in do-it.
  // Again after each one found: the notebook it took the name from may have a folder under another name too.
  for (let again = true; again;) {
    again = false;
    for (const { nb, root } of tree) {
      const s = data.notebooks[nb.id];
      if (!s || root) continue;
      // A folder the vault sync emptied but could not remove (locked here) while the other device moved it holds nothing of its notebook.
      // Only a rename or move made in do-it reads so: notes the user moved out of it into a new folder leave the notebook alone.
      const emptied = (nb.name !== s.name || visibleParent(nb, live) !== s.parentId) && vault.exists(s.folder) && !vault.markdownFiles().some((p) => isUnder(p, s.folder)) &&
        Object.values(data.notes).some((n) => n.notebookId === nb.id && !n.trashed);
      // Nor is a folder still that of a notebook other people read when one of its name below it has the notes: the user moved it in there,
      // and as a notebook of its own it would take them away from those people.
      const left = !emptied && vault.exists(s.folder);
      if (left && (!sharesBelow(nb.id) || await notesIn(nb.id, s.folder) > 0)) continue;
      const found = await renamedFolderOf(nb.id, s.folder, left);
      moves.check();
      if (found) {
        applyRebase(selection, data, s.folder, found, (p) => vault.exists(p), { found: true, clashes: (p) => hasFolder(vault, p) });
        pathsChanged();
        for (const e of Object.values(data.notebooks)) if (isUnder(e.folder, found)) e.guess = true;
        again = true;
      }
    }
  }

  const free = (folder: string) => !c.plan.retired(folder) && ![...selection.pairs.map((p) => p.folder), ...selection.excludedFolders].some((x) => lower(x) === lower(folder));
  /** Only the state moves: the files are where the other device put them. */
  const point = (to: Map<string, [string, string]>) => {
    const at = (id: string, path: string) => { for (const [top, [from, into]] of to) if (isBelow(id, top)) return rebase(path, from, into); return path; };
    for (const [id, e] of Object.entries(data.notebooks)) { const was = e.folder; e.folder = at(id, was); if (e.folder !== was) e.guess = true; if (e.parentFolder && !to.has(id)) e.parentFolder = at(id, e.parentFolder); }
    for (const n of Object.values(data.notes)) n.path = at(n.notebookId, n.path);
    pathsChanged();
  };
  /**
   * The folder with a notebook's name that holds its notes is its folder, also when names or the state say otherwise: the names alone
   * give two notebooks of one name each other's folders on a device with no state (new here, or its storage was cleared), and two
   * devices that numbered them differently would each read the other's files as the user's moves, for ever.
   */
  const matchFolders = async (): Promise<void> => {
    const groups = new Map<string, TreeNode[]>();
    for (const n of tree) if (!n.root) { const k = `${n.parentId ?? n.parentFolder}/${unnumbered(sanitizeFileName(n.nb.name))}`; groups.set(k, [...(groups.get(k) ?? []), n]); }
    if (![...groups.values()].some((g) => g.length > 1 || !data.notebooks[g[0]!.nb.id])) return;
    const ids = await idsByFile();
    moves.check();
    // A note shows its own folder to be its notebook's, and each folder further up to be that of the notebook as many levels up. Counted for
    // its notebook in all of them, it would give a notebook moved into its namesake's folder that folder: one level deeper in every run (#2874).
    const held = new Map<string, Map<string, number>>();
    for (const [p, note] of ids) {
      const row = rem.remote.get(note);
      const S = data.notes[note];
      if (row ? row.deleted_at !== null : !S || S.trashed) continue;
      // Where the user puts a file says nothing about which notebook a folder is; where they took it from does.
      const byUser = S?.movedTo !== undefined && S.movedInto !== S.notebookId;
      if (byUser && !vault.exists(dirname(S.path))) continue;
      const nbId = row?.notebook_id ?? S!.notebookId;
      if (!above.has(nbId)) continue;
      for (let folder = dirname(byUser ? S.path : p), id: string | null | undefined = nbId; folder !== '' && id; folder = dirname(folder), id = above.get(id)) {
        const of = held.get(folder) ?? new Map<string, number>();
        held.set(folder, of);
        of.set(id, (of.get(id) ?? 0) + 1);
        // The folders above one the user moved are not those of the notebooks above it.
        const nbState = data.notebooks[id];
        if (nbState?.dragged && nbState.folder === folder) break;
      }
    }
    const holds = (folder: string, id: string) => held.get(folder)?.get(id) ?? 0;
    // The tree has parents before children, and a folder is looked for where its parent's is by then.
    for (const group of groups.values()) {
      const { parentId, parentFolder } = group[0]!;
      const at = parentId === null ? parentFolder : data.notebooks[parentId]?.folder ?? (tree.some((n) => n.root && n.nb.id === parentId) ? parentFolder : undefined);
      if (at === undefined) continue;
      // Also in the folder of its parent's namesake: a device that has the two the other way round put it there, and a notebook made from it here
      // would be put in the other one there, one more in every run (#2890).
      const places = new Set([at, ...(parentId === null ? [] : [...treeIds].filter((id) => data.notebooks[id] && twins(data.notebooks, id, parentId)).map((id) => data.notebooks[id]!.folder))]);
      const found = group.flatMap(({ nb }) => {
        const name = sanitizeFileName(nb.name);
        return [...held.keys()]
          .filter((folder) => places.has(dirname(folder)) && holds(folder, nb.id) > 0 && free(folder) && isDerivedName(lower(basename(folder)), lower(name)))
          .map((folder) => ({ nb, folder, count: holds(folder, nb.id) }));
      }).sort((x, y) => y.count - x.count || Number(dirname(y.folder) === at) - Number(dirname(x.folder) === at) || (x.folder < y.folder ? -1 : 1));
      for (const { nb, folder, count } of found) {
        const s = data.notebooks[nb.id];
        const owner = Object.keys(data.notebooks).find((id) => id !== nb.id && lower(data.notebooks[id]!.folder) === lower(folder));
        if (!s) {
          if (owner === undefined) data.notebooks[nb.id] = { folder, name: nb.name, parentId: visibleParent(nb, live), version: nb.version, parentFolder: at, guess: true };
          continue;
        }
        if (s.folder === folder || !places.has(dirname(s.folder))) continue;
        if (owner === undefined) { if (holds(s.folder, nb.id) === 0) point(new Map([[nb.id, [s.folder, folder]]])); }
        else if (group.some((n) => n.nb.id === owner) && count + holds(s.folder, owner) > holds(s.folder, nb.id) + holds(folder, owner)) point(new Map([[nb.id, [s.folder, folder]], [owner, [folder, s.folder]]]));
      }
    }
  };
  await matchFolders();
  // A folder with the notebook's name, at the notebook's place, around the folder this device has for it: another device's folder for it.
  // Taken for a new notebook, each device would put the other's one level deeper in every run (#2874).
  for (const { nb, root, parentId, parentFolder } of tree) {
    const s = data.notebooks[nb.id];
    const at = parentId === null ? parentFolder : data.notebooks[parentId]?.folder;
    if (!s || root || !at || !isUnder(s.folder, at) || dirname(s.folder) === at || nb.name !== s.name || visibleParent(nb, live) !== s.parentId) continue;
    const outer = `${at}/${s.folder.slice(at.length + 1).split('/')[0]!}`;
    if (!isDerivedName(basename(outer), sanitizeFileName(nb.name)) || !free(outer) || entryHolds(outer, nb.id)) continue;
    // The user may have made it around the folder, whose notes would then leave a notebook other people read: there only a note of the
    // notebook in it tells that it is the notebook's, or that nothing could leave or come to those people.
    if (sharesBelow(nb.id) && await notesIn(nb.id, outer) === 0 && (s.dragged || !(await holdsNothing(nb.id, s.folder, outer)))) continue;
    point(new Map([[nb.id, [s.folder, outer]]]));
  }
  // A folder carried along with the one above it can have come to that of another notebook: it stays with the one that has more notes in it,
  // else with the one that did not come there by a guess. That of a pair never moves.
  // Compared as written: adoptVaultSpelling gave both the vault's case, and a vault that has two differing by case keeps both.
  for (const { nb, root } of tree) {
    const s = data.notebooks[nb.id];
    const other = s && !root ? Object.keys(data.notebooks).find((id) => id !== nb.id && data.notebooks[id]!.folder === s.folder) : undefined;
    if (!s || other === undefined) continue;
    const o = data.notebooks[other]!;
    const more = await notesIn(nb.id, s.folder) - await notesIn(other, s.folder);
    const loser = o.parentFolder !== null && (more > 0 || (more === 0 && !s.guess && o.guess)) ? other : nb.id;
    moves.check();
    point(new Map([[loser, [s.folder, freeFolder(s.folder, data.notebooks[loser]!.name, (p) => entryHolds(p, loser) || hasFolder(vault, p) || !free(p))]]]));
  }
  for (const [id, n] of Object.entries(data.notes)) if (n.path !== pathsBefore.get(id)) n.guess = true;

  for (const node of tree) {
    moves.check();
    const { nb } = node;
    const s = data.notebooks[nb.id];
    if (node.parentId !== null && skipped.has(node.parentId)) { skip(nb.id); continue; }
    const parentFolder = node.root ? null : node.parentId ? nbFolder(node.parentId) : node.parentFolder;
    if (!s) {
      // The plan predates this run's moves: build the path from the parent as it is now, and keep clear of a folder a notebook holds.
      let want = node.folder;
      if (parentFolder !== null) {
        want = join(parentFolder, basename(node.folder));
        if (entryHolds(want, nb.id)) want = join(parentFolder, uniqueName(sanitizeFileName(nb.name), (n) => entryHolds(join(parentFolder, n), nb.id)));
      }
      const guess = parentFolder !== null && vault.folders().some((f) => lower(f) === lower(want));
      let folder: string;
      try {
        folder = await ensureFolder(want);
      } catch {
        moves.check();
        const missing = want.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/')).find((p) => !vault.exists(p)) ?? want;
        failedFolders.add(missing);
        if (!data.failedFolders?.includes(missing)) tell('noticeFolderNotCreated', { folder: missing });
        skip(nb.id);
        continue;
      }
      if (guess && sharesBelow(nb.id) && await notesIn(nb.id, folder) === 0) folder = (await renamedFolderOf(nb.id, folder, true)) ?? folder;
      moves.check();
      data.notebooks[nb.id] = { folder, name: nb.name, parentId: visibleParent(nb, live), version: nb.version, parentFolder, ...(guess ? { guess } : {}) };
      continue;
    }
    if (parentFolder === null) { delete s.guess; Object.assign(s, { folder: lower(s.folder) === lower(node.rootFolder) ? s.folder : node.rootFolder, name: nb.name, parentId: visibleParent(nb, live), version: nb.version, parentFolder }); continue; }

    const base = basename(s.folder);
    const at = nbAtFolder(dirname(s.folder));
    // A folder that differs from the name, or from a numbered form of it, only by case is an existing vault folder the notebook adopted, not a rename.
    const renamed = !isDerivedName(lower(base), lower(sanitizeFileName(s.name))) && lower(cap(base, NAME_MAX)) !== lower(s.name);
    if (nb.name !== s.name || visibleParent(nb, live) !== s.parentId) {
      const to = nb.name !== s.name ? uniqueFolder(nb.id, parentFolder, nb.name) : keepOrUnique(nb.id, parentFolder, base, nb.name);
      // do-it wins over a rename or move done in the vault; the user hears of the one that is dropped.
      const dropsRename = renamed && lower(basename(to)) !== lower(base);
      const dropsMove = s.twin !== at && s.parentFolder != null && lower(dirname(s.folder)) !== lower(s.parentFolder) && lower(dirname(to)) !== lower(dirname(s.folder));
      if (dropsRename || dropsMove) tell('noticeVaultRenameDiscardedFolder', { folder: s.folder });
      if (await moveFolder(nb.id, to)) Object.assign(s, { name: nb.name, parentId: visibleParent(nb, live), version: nb.version, parentFolder: moves.at(parentFolder) });
      continue;
    }

    if (at && s.parentId !== null && twins(data.notebooks, at, s.parentId)) s.twin = at; else if (s.twin !== at || at === s.parentId) delete s.twin;
    const moved = lower(dirname(s.folder)) !== lower(parentFolder) && s.twin === undefined;
    s.version = nb.version;
    if (!moved && s.twin === undefined) delete s.dragged;
    if (!renamed && !moved) { s.parentFolder = parentFolder; continue; }

    const undo = async (key: Key) => {
      const shown = s.folder;
      if (!(await moveFolder(nb.id, uniqueFolder(nb.id, parentFolder, s.name)))) return;
      tell(key, { folder: shown });
      s.parentFolder = moves.at(parentFolder);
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
    const sentParent = dirname(s.folder);
    const res = await api.patchNotebook(nb.id, nb.version, { ...(renamed ? { name: cap(base, NAME_MAX) } : {}), ...(moved ? { parent_id: parentId } : {}) });
    if (res === 'stale' || res === 'missing') continue;
    if (res === 'refused') { moves.check(); await undo(moved ? 'noticeMoveRefused' : 'noticeNotOwnerRename'); continue; }
    // What was sent, not where the folder is by now: the user may have moved it meanwhile, which is then still to be sent.
    if (res.name !== s.name) s.oldNames = lastOf(s.oldNames, s.name);
    Object.assign(s, { name: res.name, parentId: res.parent_id, version: res.version, parentFolder: moves.at(moved ? sentParent : parentFolder) });
    if (dirname(s.folder) === s.parentFolder) delete s.dragged;
    report.pushed++;
    if (moved && res.parent_id !== parentId) {
      tell('noticeParentMismatch', { folder: s.folder });
      // Also when the move back fails: the tree's parent folder keeps the notebook placed, and the next run tries again.
      s.parentFolder = moves.at(parentFolder);
      moves.check();
      await moveFolder(nb.id, keepOrUnique(nb.id, parentFolder, base, s.name));
      s.parentFolder = moves.at(parentFolder);
    }
  }
  moves.check();
  if (failedNow.size > 0) data.failedMoves = [...failedNow]; else delete data.failedMoves;
  if (failedFolders.size > 0) data.failedFolders = [...failedFolders]; else delete data.failedFolders;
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
  // A folder whose files are all known notes' leftovers is no new notebook: files of notes of a deleted notebook (a leftover put
  // back from the trash), and copies of notes that live at another path or are no longer shown (a duplicated folder, a file of a
  // removed share, or the folder the other device's vault sync brought back after this one moved it). Only the first kind is
  // silent; a stale copy from a vault sync cannot be told from a duplicate the user made, so both are announced once.
  // The ids come from the metadata cache when it is complete, else from the files.
  const cachedIds = vault.doitIds();
  const leftovers = async (folder: string): Promise<'none' | 'quiet' | 'copies'> => {
    const below = vault.markdownFiles().filter((p) => isUnder(p, folder));
    let kind: 'quiet' | 'copies' = 'quiet';
    for (const p of below) {
      const S = data.notes[(cachedIds ? cachedIds.get(p) ?? null : readDoitId(await vault.read(p))) ?? ''];
      if (!S) return 'none';
      if (S.trashed && (byId.get(S.notebookId)?.deleted_at || await isTrashedCopy(p, S))) continue;
      // A trashed note whose notebook is alive may be restored by a file put back in a new folder.
      if (S.trashed ? byId.get(S.notebookId)?.deleted_at === null : !(S.path !== p && vault.exists(S.path))) return 'none';
      kind = 'copies';
    }
    return below.length > 0 ? kind : 'none';
  };
  /** A copy of a trashed note, also where it went with no event (see `movedCopy`): the devices would make notebooks of each other's folders for it, without end (#2890). */
  const isTrashedCopy = async (p: string, { copies = {} }: NoteState): Promise<boolean> => {
    if (copies[p] !== undefined) return true;
    const went = Object.entries(copies).filter(([q]) => !vault.exists(q));
    const text = went.length > 0 ? await vault.read(p) : '';
    for (const [, was] of went) if (await hasText(was, text)) return true;
    return false;
  };
  const announced = new Set(data.notifiedCopyFolders ?? []);
  const skippedCopies = new Set<string>();
  const pending = (data.pendingFolders ??= {});
  // A notebook this run leaves out (moved in do-it under a skipped one, or into a pair whose folder is missing) may still have its
  // folder here: not a new folder, nor is anything in it.
  const waiting = c.plan.tree.flatMap(({ nb: { id } }) => (!treeIds.has(id) && data.notebooks[id] ? [data.notebooks[id].folder] : []));
  // While a folder cannot be moved, a folder that looks new may be the one that moved (the other device's vault sync brought it),
  // so nothing new is made from folders: files in known folders still sync, and the folders are looked at again once all moves land.
  // Nothing is made in do-it when it is unclear.
  for (const folder of failedNow.size > 0 ? [] : vault.folders().sort(byDepthThenName)) {
    moves.check();
    const k = lower(folder);
    if (folderNb.has(folder) || waiting.some((w) => isUnder(folder, w)) || selection.pairs.some((p) => p.folder === folder) || !c.plan.folderTicked(folder)) continue;
    const above = dirname(folder);
    const parentId = folderNb.get(above) ?? (nullRoots().includes(above) ? null : undefined);
    if (parentId === undefined) continue;
    const left = await leftovers(folder);
    moves.check();
    if (left !== 'none') {
      if (left === 'copies') {
        skippedCopies.add(k);
        if (!announced.has(k)) tell('noticeFolderOnlyCopies', { folder });
      }
      continue;
    }
    // An empty folder with the name of a notebook that has another one, or of the notebook it is in: a device that numbered the names
    // differently, or has that notebook one level deeper, made it. So may one with nothing but that notebook's folder in it.
    const parent = parentId === null ? null : byId.get(parentId)!;
    const namesakes = children(parentId).filter((n) => data.notebooks[n.id] !== undefined && isDerivedName(basename(folder), sanitizeFileName(n.name)));
    if (!vault.markdownFiles().some((p) => isUnder(p, folder) && !namesakes.some((n) => isUnder(p, data.notebooks[n.id]!.folder) && isUnder(data.notebooks[n.id]!.folder, folder))) && (namesakes.length > 0 ||
      (parent && unnumbered(basename(folder)) === unnumbered(sanitizeFileName(parent.name))))) continue;
    if ((parent ? depthOf(parent.id, byId) : 0) + 1 > NOTEBOOK_MAX_DEPTH) { tell('noticeDepth', { folder }); continue; }
    if (parent && parent.owner_id !== me) { tell('noticeSharedFolder', { folder }); continue; }
    if (!writable) { tell('noticeFolderNotUploadedReadOnly', { folder }); continue; }
    const siblings = children(parentId);
    // The id is fixed before the insert, so a lost answer or a crash is followed by the same insert (which the server ignores), not a second notebook.
    // A key shared by two folders that differ only by case (Linux) may hold an id a notebook already took for the other one.
    if (pending[k] === undefined || data.notebooks[pending[k]] !== undefined) { pending[k] = newId(); await deps.persist?.(); moves.check(); }
    const id = pending[k];
    const row = await api.insertNotebook({
      id, owner_id: me, name: cap(basename(folder), NAME_MAX), parent_id: parentId,
      order_key: orderKeyAfter(maxKey(siblings.map((n) => n.order_key)), rnd), created_at: deps.now().toISOString(),
    });
    // A rename meanwhile moved the entry along, into a new object.
    delete data.pendingFolders?.[lower(moves.at(folder))];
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
    data.notebooks[id] = { folder: moves.at(folder), name: final.name, parentId: final.parent_id, version: final.version, parentFolder: moves.at(dirname(folder)) };
    report.pushed++;
    if (final.parent_id === parentId) { treeIds.add(id); freshNotebooks.add(id); folderNb.set(folder, id); }
  }
  moves.check();
  if (failedNow.size === 0) { if (skippedCopies.size > 0) data.notifiedCopyFolders = [...skippedCopies]; else delete data.notifiedCopyFolders; }
  // A planned id is dropped once its folder is gone or a notebook state claims it (a lost insert answer that came back through the tree).
  const folderKeys = new Set(vault.folders().map(lower));
  const stateFolders = new Set(Object.values(data.notebooks).map((s) => lower(s.folder)));
  for (const k of Object.keys(pending)) if (!folderKeys.has(k) || stateFolders.has(k)) delete pending[k];
  return { folderNb, freshNotebooks, foldersBefore };
}

/**
 * Two notebooks of one name and place, or below two such ones. Which of them a folder is depends on the device (the names are numbered
 * as they come), so a file or folder in the other one's folder is no move: two devices that disagree would send it back and forth for
 * ever. The folder of a pair's root is the same on every device.
 */
function twins(notebooks: SyncData['notebooks'], a: string, b: string): boolean {
  if (a === b) return false;
  let [x, y] = [notebooks[a], notebooks[b]];
  for (let depth = 0; depth < NOTEBOOK_MAX_DEPTH && x && y && x.parentFolder !== null && y.parentFolder !== null; depth++) {
    if (lower(sanitizeFileName(x.name)) !== lower(sanitizeFileName(y.name))) return false;
    if (x.parentId === y.parentId) return true;
    [x, y] = [notebooks[x.parentId ?? ''], notebooks[y.parentId ?? '']];
  }
  return false;
}

/** Every .md under a synced folder: which id each carries, which are new, and duplicate ids made unique. */
async function scanLocal(c: Ctx, { remote }: Remote, { folderNb }: Folders): Promise<Scan> {
  const { moves, deps, newId, tell, attempt, treeIds, canWrite } = c;
  const { vault, bases, data } = deps;
  const movedTo = new Map(Object.entries(data.notes).map(([id, S]) => [id, S.movedTo]));
  const texts = new Map<string, string>();
  const blocked = new Set<string>();
  for (const p of vault.markdownFiles().sort()) {
    if (folderNb.has(dirname(p)) && !(await attempt(async () => texts.set(p, await vault.cachedRead(p))))) blocked.add(p);
    moves.check();
  }
  const byDoit = new Map<string, string[]>();
  const idless: string[] = [];
  for (const [p, text] of texts) {
    const id = readDoitId(text);
    if (id === null) idless.push(p);
    else byDoit.set(id, [...(byDoit.get(id) ?? []), p]);
  }
  // The note's own file cannot be read: another file with its id may be a copy, so the note waits instead of moving there.
  const waiting: string[] = [];
  const held = new Set<string>();
  const wait = (id: string, paths: string[]) => { waiting.push(...paths); held.add(id); byDoit.delete(id); };
  for (const [id, paths] of [...byDoit]) if (blocked.has(data.notes[id]?.path ?? '')) wait(id, paths);
  const stamp = async (p: string, id: string, fresh = false): Promise<boolean> => {
    const was = fresh ? await vault.read(p) : texts.get(p)!;
    // The id would go into text that cannot go up, and damage it.
    if (!storable(was)) { tell('noticeUnstorable', { file: basename(p) }); return false; }
    const t = withDoitId(was, id);
    if (!(await vault.writeIf(p, was, t))) return false;
    texts.set(p, t);
    known?.set(p, id);
    byDoit.set(id, [p]);
    return true;
  };
  /** Gives a copy an id of its own, listed until its upload is confirmed, as that of any new file. */
  const ownNote = async (p: string, of: string): Promise<boolean> => {
    const id = newId().slice(0, 24) + await copyMark(of);
    moves.check();
    (data.pendingNotes ??= {})[id] = p;
    let done = false;
    await attempt(async () => { done = await stamp(p, id); });
    const S = data.notes[of];
    if (done && S) { S.copiedAt = deps.now().getTime(); if (p !== S.path) S.copyIds = lastOf(S.copyIds, id); }
    if (done) tell('noticeDuplicateId', { file: basename(p) }); else delete data.pendingNotes[id];
    return done;
  };
  const statePath = new Map(Object.entries(data.notes).filter(([, s]) => !s.trashed).map(([id, s]) => [s.path, id]));
  // A stale copy left in a retired folder is not "the note moved elsewhere": the live file is the one that counts. A file the user moved there is.
  const all = vault.doitIds();
  // shortcut: a stale copy deleted and the live file moved onto its exact path, both while Obsidian is closed, reads as a stale copy and the note goes to Trash (restorable); on Linux, since the paths are kept lower-cased, a folder that differs from a retired one only by case counts as retired (its new files do not sync, a file moved there trashes its note even with Obsidian open); track file contents per retired path (exact case) if this shows up.
  const stale = new Set(data.retiredFiles);
  const known = all && new Map([...all].filter(([p]) => !stale.has(lower(p))));
  const knownAt = new Map<string, string[]>();
  for (const [p, id] of known ?? []) knownAt.set(id, [...(knownAt.get(id) ?? []), p]);
  // The do-it form of an id-less file, with links resolved through the tracked paths only (and, for a target with no file, the links of [base]).
  const formOf = (p: string, base: string, text = texts.get(p)!, linked = idsIn(base, 'note')) => toDoit(stripDoitId(text), {
    linkFor: () => null, noteTitle: () => null, taskTitle: () => null,
    resolve: (linktext) => {
      const away = linkedForgotten(linktext, base, linked, data);
      if (away !== null) return away;
      const kept = linkedByName(linktext, base, linked, (id) => { const at = data.notes[id]?.path; return (statePath.get(at ?? '') ?? id) === id ? at : undefined; });
      if (kept !== null) return kept;
      const q = vault.resolveLink(linktext, p);
      return q === null ? linkedByOldName(linktext, base, linked, data) : statePath.get(q) ?? null;
    },
  });
  const brandNew: string[] = [];
  for (const p of idless) {
    const id = statePath.get(p);
    if (id === undefined || byDoit.has(id)) { brandNew.push(p); continue; }
    // A tracked path whose file lost its id. It is the same note only when the id is nowhere else in the vault and the
    // text is unchanged; anything else is a different file that took the path (the note moved, or the text was rewritten).
    if (known === null) continue; // the metadata cache is incomplete: cannot tell, so leave the file alone this run
    const base = (await bases.get(id)) ?? '';
    moves.check();
    if (!knownAt.has(id) && formOf(p, base) === base) { if (!(await attempt(() => stamp(p, id)))) blocked.add(p); continue; }
    // The note itself goes on without a file (see `gone`): the user deleted or moved it, and used its name again.
    brandNew.push(p);
  }
  /** Where the copy of a trashed note went while Obsidian was closed. A file at the note's own path is its file put back. */
  const movedCopy = async (id: string, { path, copies }: NoteState, was: string): Promise<string | undefined> => {
    for (const q of new Set([...(byDoit.get(id) ?? []), ...(knownAt.get(id) ?? [])])) {
      if (q === path || copies![q] !== undefined) continue;
      const text = texts.get(q) ?? await vault.read(q).catch(() => null);
      if (text !== null && await hasText(was, text)) return q;
    }
    return undefined;
  };
  for (const [id, S] of Object.entries(data.notes)) for (const [listed, was] of Object.entries(S.copies ?? {})) {
    const copies = S.copies!;
    let p = listed;
    if (!vault.exists(p)) {
      const to = await movedCopy(id, S, was);
      moves.check();
      if (to === undefined) { if (known !== null) delete copies[p]; continue; }
      delete copies[p];
      copies[to] = was;
      p = to;
    }
    const paths = byDoit.get(id);
    if (!paths?.includes(p)) continue;
    // Its file, kept when the note was trashed, and do-it has the note back: they are compared as on a device with no state.
    if (p === S.path && remote.get(id)?.deleted_at === null) { delete data.notes[id]; await bases.remove(id); break; }
    // Not the trashed note's file put back. It stays out of the sync until its text differs, as any copy.
    if (paths.length > 1) byDoit.set(id, paths.filter((x) => x !== p)); else byDoit.delete(id);
    if (await hasText(was, texts.get(p)!)) continue;
    moves.check();
    if (await ownNote(p, id)) delete copies[p];
    moves.check();
  }
  // A copy this run could not compare or give an id stays known: forgotten, the next run would take it for the note's moved file.
  const seenCopies = new Set([...blocked, ...waiting].map(lower));
  /** Keeps [p] in the list of known copies. True when it was not in it. */
  const keepKnown = (p: string): boolean => {
    seenCopies.add(lower(p));
    if (data.notifiedCopies?.includes(lower(p))) return false;
    data.notifiedCopies = [...(data.notifiedCopies ?? []), lower(p)];
    return true;
  };
  // Two devices can take different files for the note's and give each other's an id of its own, which leaves the note without one (#2873).
  // The file at its place that came with such an id goes on as the note. One this device gave the id, or the only one of a note it knows,
  // is a copy the user put there after deleting the note's.
  if (known !== null) for (const [id, { path: p, trashed, guess, notebookId }] of Object.entries(data.notes)) {
    // At a path that is a guess, the copy was there before the note's file went.
    if (trashed || guess || byDoit.has(id) || knownAt.has(id) || !texts.has(p)) continue;
    const copy = readDoitId(texts.get(p)!) ?? '';
    const files = byDoit.get(copy) ?? [];
    const nbId = remote.get(id)?.notebook_id ?? notebookId;
    if (!files.includes(p) || remote.get(id)?.deleted_at || !treeIds.has(nbId) || !canWrite(nbId) || !canWrite(folderNb.get(dirname(p))!)) continue;
    if (data.pendingNotes?.[copy] !== undefined || (data.notes[copy] && files.length < 2)) continue;
    const [mark, base] = [await copyMark(id), await bases.get(id)];
    moves.check();
    // An older text would take the newer lines out of do-it.
    const lines = new Set(formOf(p, base ?? '').split('\n'));
    if (!copy.endsWith(mark) || !base?.split('\n').every((l) => lines.has(l))) continue;
    await attempt(async () => {
      if (!(await stamp(p, id))) return;
      if (files.length > 1) byDoit.set(copy, files.filter((x) => x !== p)); else byDoit.delete(copy);
    });
    moves.check();
  }
  const wasCopy = new Set(data.notifiedCopies);
  // Of that note: the vault sync can put another one's file at the path of a backup.
  const isBackup = (p: string, id: string) => data.outsideCopies?.[lower(p)] === id;
  const copied = new Set([...byDoit].flatMap(([id, paths]) => (paths.length > 1 ? [id] : [])));
  const copyTexts = new Set(data.copyTexts);
  for (const [id, paths] of [...byDoit]) {
    const S = data.notes[id];
    if (copyTexts.size > 0 && S && !S.trashed && !paths.includes(S.path)) {
      // A known copy renamed while Obsidian was closed. One with the last synced text cannot be told from the note's file renamed, and is as good.
      const base = (await bases.get(id)) ?? '';
      for (const p of paths) if (formOf(p, base) !== base && copyTexts.has(await textHash(texts.get(p)!))) wasCopy.add(lower(p));
      moves.check();
    }
    // The file at the note's path is its own, whatever its text, unless the path is a guess (see `NoteState.guess`), or the user moved its file
    // elsewhere, where it still is, and this one lacks lines of the last synced text; else the one that waits.
    let went = S?.movedTo !== undefined && S.movedTo !== S.path && paths.includes(S.path) && [...paths, ...(knownAt.get(id) ?? [])].includes(S.movedTo);
    if (went) {
      const base = (await bases.get(id)) ?? '';
      moves.check();
      const lines = new Set(formOf(S!.path, base).split('\n'));
      went = !base.split('\n').every((l) => lines.has(l));
    }
    const own = (S?.guess ? undefined : paths.find((p) => p === (went ? S?.movedTo : S?.path))) ?? paths.find((p) => p === S?.unsure?.at);
    if (S && !S.trashed && !unsettled(S) && own === undefined && treeIds.has(remote.get(id)?.notebook_id ?? S.notebookId)) {
      // The vault sync can bring an older copy this device never saw. While another file is known to be the note's, one with other text is a copy.
      const base = (await bases.get(id)) ?? '';
      // Do-it's text of now is no older one either.
      const others = paths.filter((p) => { const form = formOf(p, base); return form !== base && form !== remote.get(id)?.content; });
      // How much of the last synced text a file still has: of two edited ones, the older copy has less.
      const kept = (text: string) => { const lines = new Set(text.split('\n')); return base.split('\n').filter((l) => lines.has(l)).length; };
      const most = Math.max(...others.map((p) => kept(formOf(p, base))));
      // Whether the file at [q], outside the scan, is the note's. One that cannot be read may be.
      const isOwn = async (q: string) => {
        if (q !== S.path && isBackup(q, id)) return false;
        const text = await vault.read(q).catch(() => null);
        if (text === null) return q === S.path || !wasCopy.has(lower(q));
        if (readDoitId(text) !== id) return false;
        const form = formOf(q, base, text);
        return q === S.path || form === base || (!wasCopy.has(lower(q)) && kept(form) > most);
      };
      let found = paths.some((p) => !others.includes(p) && !wasCopy.has(lower(p)));
      if (others.length > 0) for (const q of new Set([S.path, ...(knownAt.get(id) ?? [])])) {
        found ||= !texts.has(q) && vault.exists(q) && await isOwn(q);
      }
      moves.check();
      // Obsidian has not read every file: whether the note's is among them is not known yet.
      if (!found && known === null && others.length === paths.length) { wait(id, paths); continue; }
      if (found) for (const p of others) wasCopy.add(lower(p));
    }
    let keep = own ?? paths.find((p) => p === S?.path && !wasCopy.has(lower(p))) ?? paths.find((p) => !wasCopy.has(lower(p))) ?? paths[0]!;
    if (S && !S.trashed && !unsettled(S) && own === undefined && wasCopy.has(lower(keep))) {
      // The note's own file is gone and only known copies are left. One that is not the last synced text would put its own over the note's.
      const base = (await bases.get(id)) ?? '';
      moves.check();
      for (const p of paths) if (formOf(p, base) !== base) {
        if (!(await ownNote(p, id))) keepKnown(p);
        moves.check();
        const rest = byDoit.get(id)!.filter((x) => x !== p);
        if (rest.length > 0) byDoit.set(id, rest); else byDoit.delete(id);
      }
      if ((byDoit.get(id)?.length ?? 0) < 2) continue;
      paths.splice(0, paths.length, ...byDoit.get(id)!);
      keep = paths[0]!;
    }
    // Another file with the note's id may hold do-it's newer lines, which the note's own (an older save) would take out. While it is no
    // note of its own yet, the note waits: one run only, as the vault may refuse that file for good.
    if (own !== undefined) for (const p of knownAt.get(id) ?? []) if (p !== own && blocked.has(p) && keepKnown(p)) held.add(id);
    if (paths.length < 2) continue;
    byDoit.set(id, [keep]);
    for (const p of paths) {
      if (p === keep) continue;
      // The note's own text: a copy the vault sync left (two devices wrote the note), or one not edited yet. It stays out of
      // the sync until its text differs, so a file that arrives for a note this device wrote too never becomes a second note.
      if (texts.get(p) === texts.get(keep)) {
        // Told once per copy, not on every run; the list keeps only the copies that still exist.
        if (keepKnown(p)) tell('noticeSameCopy', { file: basename(p), note: basename(keep) });
        continue;
      }
      if (!(await ownNote(p, id)) && keepKnown(p) && own !== undefined) held.add(id);
      moves.check();
    }
  }
  data.notifiedCopies = data.notifiedCopies?.filter((p) => seenCopies.has(p));
  if (!data.notifiedCopies?.length) delete data.notifiedCopies;
  const copies = new Set(data.notifiedCopies);
  const hashes = await Promise.all([...texts].flatMap(([p, t]) => (copies.has(lower(p)) ? [textHash(t)] : [])));
  moves.check();
  if (hashes.length > 0) data.copyTexts = hashes; else delete data.copyTexts;
  if (known !== null) {
    const outside = [...known].filter(([p, id]) => {
      const S = data.notes[id];
      return S && !S.trashed && p !== S.path && !folderNb.has(dirname(p)) && (isBackup(p, id) || known.get(S.path) === id);
    });
    if (outside.length > 0) data.outsideCopies = Object.fromEntries(outside.map(([p, id]) => [lower(p), id])); else delete data.outsideCopies;
  }
  const loc = new Map([...byDoit].map(([id, paths]) => [id, paths[0]!]));
  return { held, texts, loc, brandNew, blocked, stamp, known, wasCopy, movedTo, copied };
}

const withOldName = (aliases: string[] | undefined, oldPath: string): string[] =>
  [...new Set([...(aliases ?? []), lower(stem(oldPath)), lower(oldPath.replace(/\.md$/i, ''))])].slice(-6);

/** Every note, per id, then the links that could not be rendered before their targets existed. */
async function syncNotes(c: Ctx, rem: Remote, folders: Folders, scan: Scan): Promise<void> {
  const { moves, deps, report, me, byId, treeIds, newId, rnd, tell, canWrite, isShared, isUnsure, denied, nbFolder, ensureFolder, taken, reserve, release, attempt, failed } = c;
  const { api, vault, bases, selection, data } = deps;
  const { remote, ingest, taskTitles, linkedTitles } = rem;
  const { folderNb, freshNotebooks } = folders;
  const { held, texts, loc, brandNew, blocked, stamp, known: idPaths, wasCopy } = scan;
  let newFileDenied = false;
  /** Files that would go to a notebook other people read by a folder that is only a guess. */
  const keptFiles: Record<string, string> = {};

  const pathOf = new Map<string, string>();
  const idAt = new Map<string, string>();
  // The paths of [idAt] by lower-cased file name: a link that leads nowhere is looked up on every run, and must not scan the vault.
  const pathsNamed = new Map<string, Set<string>>();
  const setPath = (id: string, p: string | null) => {
    const old = pathOf.get(id);
    if (old !== undefined) { idAt.delete(old); pathsNamed.get(lower(basename(old)))?.delete(old); }
    if (p === null) { pathOf.delete(id); return; }
    pathOf.set(id, p);
    idAt.set(p, id);
    const name = lower(basename(p));
    if (!pathsNamed.has(name)) pathsNamed.set(name, new Set());
    pathsNamed.get(name)!.add(p);
  };
  for (const [id, p] of loc) setPath(id, p);
  // The vault-wide id → path view; with no cache entry for some file it cannot rule out "moved elsewhere", so nothing is deleted.
  const idPathOf = new Map([...(idPaths ?? [])].map(([p, id]) => [id, p]));
  /** Where in [paths] the note's file is, which may still carry another note's id (see `carries`). */
  const foundIn = (paths: Map<string, string>, id: string, S: NoteState) => paths.get(id) ?? (S.carries === undefined ? undefined : paths.get(S.carries));
  /** Whether nothing of the note is at its path: no file, or one that carries another note's id. */
  const left = (id: string, S: NoteState): boolean => {
    if (!vault.exists(S.path)) return true;
    const holder = idAt.get(S.path) ?? idPaths?.get(S.path);
    return holder !== undefined && holder !== id && holder !== S.carries;
  };
  const folderOwner = (folder: string) => Object.keys(data.notebooks).find((id) => data.notebooks[id]!.folder === folder);
  let renamedAny = false;
  // Links follow a renamed file, so its new name has to be known should the file go later.
  for (const [id, f] of Object.entries(data.forgottenNotes ?? {})) {
    const p = idPathOf.get(id);
    if (p === undefined || p === f.path) continue;
    f.aliases = withOldName(f.aliases, f.path);
    f.path = p;
  }

  // Link texts a tracked file used to have: Obsidian only rewrites links to a renamed file when its own setting says so.
  const aliasIndex = new Map<string, string[]>();
  const indexAliases = (id: string, S: NoteState) => {
    for (const a of S.aliases ?? []) aliasIndex.set(a, [...new Set([...(aliasIndex.get(a) ?? []), id])]);
  };
  for (const [id, S] of Object.entries(data.notes)) if (!S.trashed) indexAliases(id, S);
  const rememberName = (id: string, S: NoteState, oldPath: string) => {
    S.aliases = withOldName(S.aliases, oldPath);
    indexAliases(id, S);
  };

  const unknown = [...loc.keys()].filter((id) => data.notes[id] === undefined && !remote.has(id));
  if (unknown.length > 0) ingest(await api.notesByIds(unknown), true);

  // A trashed note whose file is back: the poll will not return its row again, so read it.
  const comeBack = [...loc.keys()].filter((id) => data.notes[id]?.trashed && !data.notes[id].missing && !remote.has(id));
  if (comeBack.length > 0) ingest(await api.notesByIds(comeBack), true);

  // A note moved in do-it from an unticked notebook into a ticked one, past this device's cursor (or whose move-in was cut short),
  // has no row in this run. Read it once; only a live row in the tree counts, so a trashed one never reaches the trash branch.
  // Absent list (an upgrade, a takeover, a reset): every such note once. Present: only the ones a blocked move-in left behind.
  const onUnticked = (id: string, S: NoteState) => !S.trashed && !treeIds.has(S.notebookId) && !remote.has(id);
  const stuckIds = Object.entries(data.notes).filter(([id, S]) => onUnticked(id, S) && (!data.movedInPending || data.movedInPending.includes(id))).map(([id]) => id);
  if (stuckIds.length > 0) ingest((await api.notesByIds(stuckIds)).filter((r) => r.deleted_at === null && treeIds.has(r.notebook_id)), true);
  const movedInPending = new Set<string>();
  moves.check();

  // [prior]: the do-it text the source last synced with. The files of the notes it links to may be outside the synced folders (an
  // unticked notebook), trashed or held: a link to them is kept, and the source is not uploaded with the link turned into text.
  // [labels]: the task titles the source shows, for tasks whose title this run did not read.
  const ctxFor = (source: string, prior = '', labels?: Map<string, string>): LinkContext => {
    const linked = idsIn(prior, 'note');
    // [linked] by lower-cased name, so a note with thousands of links does not compare each with every other. A context is used at once, so no path changes under it.
    let byName: Map<string, Set<string>> | null = null;
    const linkedNamed = (linktext: string): Iterable<string> => {
      if (byName === null) {
        byName = new Map();
        for (const id of linked) for (const p of [pathOf.get(id), data.notes[id]?.path]) {
          if (p === undefined) continue;
          const name = lower(stem(p));
          if (!byName.has(name)) byName.set(name, new Set());
          byName.get(name)!.add(id);
        }
        for (const id of linked) for (const p of [data.forgottenNotes?.[id]?.path, ...(data.forgottenNotes?.[id]?.aliases ?? [])]) {
          if (p === undefined) continue;
          const name = lower(stem(p));
          if (!byName.has(name)) byName.set(name, new Set());
          byName.get(name)!.add(id);
        }
      }
      return byName.get(lower(basename(linktext))) ?? [];
    };
    return {
      linkFor: (id) => { const p = pathOf.get(id); return p !== undefined && vault.exists(p) ? vault.linkText(p, source) : null; },
      noteTitle: (id) => data.notes[id]?.title ?? remote.get(id)?.title ?? linkedTitles.get(id) ?? data.forgottenNotes?.[id]?.title ?? null,
      taskTitle: (id) => taskTitles[id] ?? labels?.get(id) ?? null,
      resolve: (linktext) => {
        const away = linkedForgotten(linktext, prior, linkedNamed(linktext), data);
        if (away !== null) return away;
        // A linked note whose file is gone and whose path another note's file took is not what the name means any more.
        const kept = linkedByName(linktext, prior, linkedNamed(linktext), (id) => { const at = pathOf.get(id) ?? data.notes[id]?.path; return at !== undefined && (idAt.get(at) ?? idPaths?.get(at) ?? id) === id ? at : undefined; });
        if (kept !== null) return kept;
        // The metadata cache can lag a file written a moment ago, so fall back to our own paths.
        let p = vault.resolveLink(linktext, source);
        if (p === null) {
          const want = lower(`${linktext}.md`);
          const hits = [...(pathsNamed.get(basename(want)) ?? [])].filter((q) => lower(q) === want || lower(q).endsWith(`/${want}`));
          p = hits.length === 1 ? hits[0]! : null;
        }
        if (p !== null) {
          if (idAt.has(p)) return idAt.get(p)!;
          // With the metadata cache incomplete, the tracked path stands for the id the file carries.
          const id = idPaths === null ? Object.entries(data.notes).find(([, S]) => S.path === p)?.[0] : idPaths.get(p);
          return id !== undefined && linked.has(id) ? id : null;
        }
        const named = aliasIndex.get(lower(linktext));
        if (named?.length === 1) return named[0]!;
        // Only a note tracked here had a file the link named; a title alone would depend on what this run happened to fetch.
        return linkedByPath(linktext, linkedNamed(linktext), (id) => [data.notes[id]?.path ?? '']);
      },
    };
  };
  const localForm = (text: string, path: string, prior = '') => toDoit(stripDoitId(text), ctxFor(path, prior));

  // Text that links literally ("[[Beta]]" once Beta is synced) reads back as a token, so an untouched file can differ from the base:
  // a file that reads like the file the base renders to has not been edited, and reads as the base.
  const editedForm = (text: string, path: string, base: string) => {
    const read = localForm(text, path, base);
    return read !== base && read === localForm(withDoitId(toVault(base, ctxFor(path, base)), NIL_ID), path, base) ? base : read;
  };

  const drop = async (id: string) => { delete data.notes[id]; await bases.remove(id); setPath(id, null); };
  const refresh = async (id: string) => { const [row] = await api.notesByIds([id]); if (row) remote.set(id, row); };
  const refused = new Set<string>();
  // Notes whose patch was refused because of the move: the retry sends the rest without it.
  const refusedMove = new Set<string>();
  // A retry (stale row, refused move) inserts the same conflict copy again, which the server ignores: count it once.
  const copyCounted = new Set<string>();
  // The do-it text each file got this run, and the exact file text: the link pass may only replace that, never what the user typed since.
  const written = new Map<string, { content: string; text: string; labels?: Map<string, string> }>();

  const lastKeys = new Map<string, string | null>();
  const nextKey = async (nbId: string) => {
    if (!lastKeys.has(nbId)) lastKeys.set(nbId, freshNotebooks.has(nbId) ? null : maxKey(await api.orderKeysIn(nbId)));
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

  // The titles of [content]'s tasks, before a file is written: only the rows this run fetched brought theirs. What the file
  // shows now ([labels]) will do; else they are read, in one request per run that also covers every note whose file is gone.
  let askedTitles = false;
  const needTitles = async (content: string, labels?: Map<string, string>) => {
    const missing = new Set([...idsIn(content, 'task')].filter((t) => !(t in taskTitles) && !labels?.has(t)));
    if (missing.size === 0 || askedTitles) return;
    askedTitles = true;
    for (const [id, S] of Object.entries(data.notes)) {
      if (loc.has(id) || S.trashed || !treeIds.has(S.notebookId)) continue;
      for (const t of idsIn((await bases.get(id)) ?? '', 'task')) if (!(t in taskTitles)) missing.add(t);
    }
    Object.assign(taskTitles, await api.taskTitles([...missing]));
  };

  // A create that fails can leave an empty or cut file behind (a full disk). It is this plugin's to finish, not a note the user
  // wrote. One cut after its properties has its id, so `adopt` finishes it.
  const halfMade = data.halfMade ??= {};
  const ownCut = (p: string) => {
    const text = texts.get(p);
    if (text === undefined) return p in halfMade && blocked.has(p);
    return isCut(data, p, text);
  };
  /** Creates a file named after [base] in [folder]; [render] answers its text once the path is known. */
  const createFile = async (folder: string, base: string, render: (path: string) => string): Promise<{ path: string; text: string }> => {
    await ensureFolder(folder);
    const path = join(folder, `${uniqueName(base, (n) => { const p = join(folder, `${n}.md`); return taken(p) && !ownCut(p); })}.md`);
    const text = render(path);
    try {
      if (!ownCut(path)) await vault.create(path, text);
      else if (await vault.writeIf(path, texts.get(path) ?? '', text)) texts.set(path, text);
      else throw new VaultError(path, true, 'typed into meanwhile');
    } catch (e) {
      if (!(e instanceof VaultError)) throw e;
      // A vault that wrote the file and then threw has written it.
      if (!vault.exists(moves.at(path)) || (await vault.read(moves.at(path)).catch(() => null)) !== text) {
        halfMade[moves.at(path)] = text.slice(0, text.length - withoutProperties(text).length);
        // Not tried again in this run, under a second name.
        const id = readDoitId(text);
        if (id !== null) { blocked.add(path); idPathOf.set(id, path); }
        throw e;
      }
    }
    reserve(path);
    return { path: moves.at(path), text };
  };

  /** Remembers the notebooks a note was in when its state is written anew or moves on. */
  const keepLeft = (S: NoteState, was: NoteState | undefined) => {
    const left = was && was.notebookId !== S.notebookId ? lastOf(was.left, was.notebookId) : was?.left;
    if (left) S.left = left;
  };
  // Creates the file for a server row and starts tracking it.
  const writeNew = async (id: string, srv: Srv) => {
    if (!treeIds.has(srv.notebook_id)) { await drop(id); return; } // the note lives in a notebook we do not sync
    await needTitles(srv.content);
    const { path, text } = await createFile(nbFolder(srv.notebook_id), sanitizeFileName(srv.title), (p) => withDoitId(toVault(srv.content, ctxFor(p)), id)).catch(async (e: unknown) => {
      // With no state the next run writes the file anew; a state with no file would read as a delete.
      if (e instanceof VaultError) await drop(id);
      throw e;
    });
    written.set(id, { content: srv.content, text });
    await bases.set(id, srv.content);
    const was = data.notes[id];
    data.notes[id] = { path: moves.at(path), baseCapturedAt: srv.updated_at, title: srv.title, version: srv.version, notebookId: srv.notebook_id, trashed: false };
    keepLeft(data.notes[id], was);
    setPath(id, path);
    report.pulled++;
  };

  // The notebook of a note trashed with it is off the tree by now, so a failed trash is remembered here to be tried again.
  const trashFailed = new Set<string>();
  let trashedHere = false;
  let filesById: Map<string, string[]> | null = null;
  // A file outside the synced folders that cannot be read holds back no trash from do-it: a copy missed for it can only bring its note back.
  const readableOutside = () => idsOutsideSynced().catch((e: unknown) => { if (e instanceof VaultError) return []; throw e; });
  /** The vault's files with the note's id: one that is missed when the note is trashed would bring it back later. While Obsidian has not read every file, the files tell. */
  const filesOf = async (id: string): Promise<string[]> => {
    filesById ??= pathsById([...[...texts].flatMap(([p, t]): [string, string][] => { const x = readDoitId(t); return x === null ? [] : [[p, x]]; }), ...[...(idPaths ?? await readableOutside())].filter(([p]) => !texts.has(p))]);
    return (filesById.get(id) ?? []).filter((p) => vault.exists(p));
  };
  const copiesOf = async (id: string, path?: string): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const p of await filesOf(id)) {
      if (p === path) continue;
      const text = await vault.read(p);
      if (readDoitId(text) === id) out[p] = await textHash(text);
    }
    return out;
  };
  /** Tracks the file of a note that is in do-it's Trash, and the note's other [copies], as copies of it: each stays, and becomes a note of its own once its text changes. */
  const keepTrashed = (id: string, R: RemoteNote, path: string, hash: string, copies: Record<string, string>) => {
    const at = moves.at(path);
    const was = data.notes[id];
    const kept = Object.fromEntries(Object.entries({ ...copies, [path]: hash }).map(([p, t]) => [moves.at(p), t]));
    data.notes[id] = { path: at, baseCapturedAt: R.updated_at, title: R.title, version: R.version, notebookId: R.notebook_id, trashed: true, copies: kept };
    keepLeft(data.notes[id], was);
    setPath(id, null);
  };
  const trashRemote = async (id: string, S: NoteState, R: RemoteNote, scanned: string | undefined) => {
    let path = scanned;
    const holder = idAt.get(S.path) ?? idPaths?.get(S.path);
    if (path === undefined && holder !== undefined && (holder === id || holder === S.carries) && vault.exists(S.path)) path = S.path;
    if (path === undefined) {
      // Renamed or moved since the last run into a folder that is not scanned, as that of its deleted notebook. One the user moved
      // out of the synced folders stays there. The file at the note's own path may be another one by now, so it comes last.
      const outside = await idsOutsideSynced();
      const places = [...await filesOf(id), ...[...outside].flatMap(([p, x]) => (x === id && vault.exists(p) ? [p] : []))];
      moves.check();
      const inside = places.filter((p) => coversFolder(selection, dirname(p)));
      path = places.length > 0 ? inside.find((p) => !wasCopy.has(lower(p))) ?? inside[0] : left(id, S) ? undefined : S.path;
    }
    const keepCopies = (copies: Record<string, string>, name: string) => {
      for (const [p, t] of Object.entries(copies)) {
        (S.copies ??= {})[moves.at(p)] = t;
        if (coversFolder(selection, dirname(p))) tell('noticeTrashedCopy', { file: basename(p), note: basename(name) });
      }
    };
    if (path !== undefined && wasCopy.has(lower(path))) {
      // The note's own file went first (another device trashed it, and the vault sync followed): what is left is a copy.
      const copies = await copiesOf(id);
      moves.check();
      setPath(id, null);
      keepCopies(copies, S.path);
      path = undefined;
    }
    if (path !== undefined && vault.exists(path)) {
      // A local edit the server never saw must not go to the trash with the note: keep the file, stop tracking.
      const base = (await bases.get(id)) ?? '';
      const copies = await copiesOf(id, path);
      const text = await vault.read(path); // last, so that nothing typed meanwhile goes to the trash
      moves.check();
      if (editedForm(text, path, base) !== base) {
        keepTrashed(id, R, path, await textHash(text), copies);
        tell('noticeTrashedWhileEdited', { file: basename(path) });
        return;
      }
      // The file is still there (a folder above it may have moved just then): keep the state as it is, so the row is read again next run and the file is not taken for a new note.
      if (!(await vault.trash(path)) || vault.exists(moves.at(path))) { trashFailed.add(id); return; }
      release(path);
      setPath(id, null);
      report.pulled++;
      keepCopies(copies, path);
    }
    S.trashed = true;
    forgetMove(S);
    S.version = R.version;
    trashedHere = true;
  };

  // New files that cannot go up are left as they are, with one notice per run rather than one per file.
  const canInsert = (path: string): boolean => {
    if (!storable(stem(path)) || !storable(texts.get(path)!)) {
      tell('noticeUnstorable', { file: basename(path) });
      return false;
    }
    if (codePoints(stem(path)) > NOTE_TITLE_MAX || codePoints(localForm(texts.get(path)!, path)) > NOTE_CONTENT_MAX) {
      tell('noticeTooLong', { file: basename(path) });
      return false;
    }
    const nbId = folderNb.get(dirname(path))!;
    if (!canWrite(nbId)) {
      if (!newFileDenied) { newFileDenied = true; denied(path); }
      return false;
    }
    if (isUnsure(nbId)) keptFiles[path] = nbId;
    return !isUnsure(nbId);
  };

  // A file whose id the server does not know becomes a new note. [foreignId]: the id came from the file, so the server may
  // hold a row with it that this client cannot see; the file then gets an id of its own.
  const insertLocal = async (path: string, id: string, foreignId = false): Promise<void> => {
    // Inserted by an earlier run that could not write the new id: only that is left, and the next run uploads what was typed since.
    const own = foreignId ? Object.entries(data.notes).find(([, S]) => S.carries === id && (S.path === path || !vault.exists(S.path)) && !S.trashed) : undefined;
    if (own) {
      if (await stamp(path, own[0])) {
        delete own[1].carries;
        setPath(id, null);
        setPath(own[0], path);
        if (own[1].path !== path) { rememberName(own[0], own[1], own[1].path); own[1].path = moves.at(path); }
      }
      return;
    }
    const foreign = id;
    let refusedStamp: VaultError | null = null;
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
        try { if (!(await stamp(path, own)) && !(await stamp(path, own, true))) return; } catch (e) {
          if (!(e instanceof VaultError)) throw e;
          refusedStamp = e;
        }
        setPath(id, null);
        id = own;
      }
    }
    if (!row) return denied(path);
    // Sent by an earlier run whose answer was lost, and changed in do-it since: the next run compares the two texts, as for any file with no state.
    if (row.version > 1) { if (refusedStamp) throw refusedStamp; return; }
    // What the server holds: an insert that landed late returns its older text, and the typing since then still has to go up.
    await bases.set(id, row.content);
    const S: NoteState = { path: moves.at(path), baseCapturedAt: row.updated_at, title: row.title, version: row.version, notebookId: row.notebook_id, trashed: false, ...(refusedStamp ? { carries: foreign } : {}) };
    data.notes[id] = S;
    delete data.pendingNotes?.[id];
    setPath(id, path);
    report.pushed++;
    await syncLinks(id, S, '', content);
    if (refusedStamp) throw refusedStamp;
  };

  // A file with a server row but no state: same text means it is the same note; otherwise merge against an empty base (a conflict copy).
  const adopt = async (id: string, R: RemoteNote | undefined, path: string): Promise<boolean> => {
    if (!R) { delete data.notes[id]; if (canInsert(path)) await insertLocal(path, id, true); return false; }
    const text = texts.get(path)!;
    if (R.deleted_at !== null) {
      // Trashed here or on another device, whose vault sync may be late, or put back by the user: this device cannot tell.
      keepTrashed(id, R, path, await textHash(text), await copiesOf(id, path));
      tell('noticeTrashedFile', { file: basename(path) });
      return false;
    }
    if (!treeIds.has(R.notebook_id)) return false;
    const same = editedForm(text, path, R.content) === R.content;
    // A file this plugin could not finish writing holds the start of do-it's text and nothing of the user's.
    const labels = taskLabels(text);
    if (path in halfMade) await needTitles(R.content, labels);
    const unfinished = !same && path in halfMade && withDoitId(toVault(R.content, ctxFor(path, '', labels)), id).startsWith(text);
    // Only another device, or a state this one lost, can have given the file its id.
    if (same) data.sharedVault = true;
    await bases.set(id, same ? R.content : unfinished ? localForm(text, path, R.content) : '');
    // The notebook of the folder it sits in, not the remote one: a note moved to this notebook in do-it while its file stayed behind reads as a do-it move, not a local one.
    // A name that differs from do-it's title cannot be told from a rename made in do-it: do-it's title wins, as when both renamed.
    const title = isDerivedName(stem(path), sanitizeFileName(R.title)) ? R.title : stem(path);
    data.notes[id] = {
      path: moves.at(path), baseCapturedAt: same ? R.updated_at : '', title, version: R.version, notebookId: folderNb.get(dirname(path)) ?? R.notebook_id, trashed: false,
      // Never edited since its insert, so the answer to that insert may have been lost before the links went up.
      ...(same && R.version === 1 && idsIn(R.content, 'task').size > 0 ? { linksPending: true } : {}),
    };
    return reconcile(id, data.notes[id], R, (await bases.get(id)) ?? '', path);
  };

  // The circuit breaker for a vault that merely looks emptied: when a notebook, or the run as a whole, is missing more
  // than MASS_DELETE_MIN files and more than half of its tracked notes, none of those deletes is sent. The user lets them
  // through with confirmedDeletes (ids copied from heldDeletes), so a real bulk delete is not stuck behind the breaker.
  const confirmed = new Set(data.confirmedDeletes ?? []);
  const hold = new Set<string>();
  const heldNow = new Set<string>();

  // The metadata cache has no id for a file whose frontmatter is not valid YAML, but the engine reads it by text: before
  // a delete goes out, look through the files outside the synced folders, once per run.
  let idsByText: Promise<Map<string, string>> | null = null;
  const idsOutsideSynced = (): Promise<Map<string, string>> => idsByText ??= (async () => {
    const out = new Map<string, string>();
    const retired = new Set(data.retiredFiles);
    const cached = new Set(idPaths?.keys());
    for (const p of vault.markdownFiles()) {
      if (texts.has(p) || cached.has(p) || retired.has(lower(p))) continue;
      const id = readDoitId(await vault.read(p));
      if (id !== null) out.set(p, id);
    }
    return out;
  })();
  let outsidePaths: Map<string, string> | null = null;
  const pathsOutsideSynced = async () => outsidePaths ??= new Map([...await idsOutsideSynced()].map(([p, id]) => [id, p]));

  // The file is gone from the synced folders: a delete in the vault, unless the guards below say otherwise.
  const gone = async (id: string, S: NoteState, R: RemoteNote | undefined, base: string): Promise<boolean> => {
    moves.check();
    if (idPaths === null) return false;
    // A file with no id at its path may be the note's. In an unticked folder it is another one that took the place: no delete goes out from there.
    if (!left(id, S) && (c.plan.folderTicked(dirname(S.path)) || idPaths.has(S.path))) return false;
    moves.check();
    // Moved out of the synced folders: stop syncing it but keep the state, so it is neither deleted nor re-created. One the user
    // moved to another synced folder since the scan is the next run's: a state that took only its path would never sync again.
    const follow = (path: string): false => {
      if (folderNb.has(dirname(path))) return false;
      S.path = path;
      delete S.guess;
      forgetMove(S);
      // A move in do-it has no file to move here. Not taken now, it would undo the one the user makes when the file comes back (#2890).
      if (R && treeIds.has(R.notebook_id)) enter(S, R.notebook_id);
      return false;
    };
    const elsewhere = foundIn(idPathOf, id, S);
    if (elsewhere !== undefined) return follow(elsewhere);
    if (!treeIds.has(S.notebookId)) return false;
    const outside = await pathsOutsideSynced();
    moves.check();
    const moved = foundIn(outside, id, S);
    if (moved !== undefined) return follow(moved);
    const srv: Srv = R ?? { title: S.title, content: base, notebook_id: S.notebookId, version: S.version, updated_at: S.baseCapturedAt };
    // Edited in do-it meanwhile: keep it. Also when it changed there twice, which can be a trash and a restore: the vault sync of the
    // device that saw the first took the file away here.
    if (R && (R.content !== base || (S.version > 0 && R.version > S.version + 1 && !confirmed.has(id)))) { await writeNew(id, R); return false; }
    // Moved out of the synced folders by an earlier run, and deleted there: that is no delete of the note, which gets a file again.
    const at = folderOwner(dirname(S.path));
    if (!c.plan.folderTicked(dirname(S.path)) || !(isUnder(S.path, nbFolder(S.notebookId)) || (at !== undefined && (at === S.twin || twins(data.notebooks, at, S.notebookId))))) { await writeNew(id, srv); return false; }
    // A branch ticked again after its files were removed: they come back instead of reading as deletes.
    if (!data.syncedNotebooks.includes(S.notebookId)) { await writeNew(id, srv); return false; }
    if (!canWrite(S.notebookId)) { denied(S.path); await writeNew(id, srv); return false; }
    if (hold.has(id)) { heldNow.add(id); return false; }
    // No wait when the user put one of those copies in its place: another device would bring the note back beside it.
    const replaced = S.copyIds?.some((n) => loc.get(n) === S.path);
    if (!replaced && data.sharedVault && S.copiedAt !== undefined && Math.abs(deps.now().getTime() - S.copiedAt) < MOVE_WAIT_MS) return false;
    const res = await api.patchNote(id, srv.version, { deleted_at: deps.now().toISOString() });
    if (res === 'stale') { await refresh(id); return true; }
    if (res === 'refused') { denied(S.path); await writeNew(id, srv); return false; }
    if (res === 'missing') { markMissing(S); return false; }
    S.trashed = true;
    forgetMove(S);
    S.version = res.version;
    S.baseCapturedAt = res.updated_at;
    report.pushed++;
    return false;
  };

  /** The note is in [nb] from now on: which folders its file may be in is asked anew. */
  const enter = (S: NoteState, nb: string) => {
    if (S.notebookId === nb) return;
    S.left = lastOf(S.left, S.notebookId);
    S.notebookId = nb;
    delete S.twin;
    delete S.undone;
  };
  /** A move seen before the file left, or the note was trashed, says nothing of a file that comes later. */
  const forgetMove = (S: NoteState) => { delete S.movedTo; delete S.movedInto; delete S.unsure; };
  /** Notes this run took out of do-it's Trash because a file of theirs is back. */
  const revived = new Set<string>();
  /**
   * Whether a file in the folder of another notebook may be there through no move of the user: another device has that folder for the
   * note's own notebook (its name is or was that one's), or is behind and brought back a place the note has left. Only a move Obsidian
   * told of counts then, and always for a notebook that other people read: nobody can tell that this device knows all the note's places.
   */
  const unclearMove = (id: string, S: NoteState, version: number, path: string, to: string): boolean => {
    // Nobody else reads a notebook this run made.
    if (folders.freshNotebooks.has(to) || (S.movedInto === to && dirname(S.movedTo!) === dirname(path))) return false;
    // Version 0 only asks for the row again.
    if (S.unsure?.in === to || isShared(to) || revived.has(id) || S.left?.includes(to) || (S.version > 0 && version > S.version + 1)) return true;
    const [own, other] = [data.notebooks[S.notebookId], data.notebooks[to]];
    // The folder of a pair is the same on every device, so the names below two of them do not mix.
    const pair = (folder: string) => selection.pairs.find((p) => isUnder(folder, p.folder));
    if (!own || !other || own.parentFolder === null || other.parentFolder === null || pair(own.folder) !== pair(other.folder)) return false;
    const names = [own.name, ...(own.oldNames ?? [])].map((n) => lower(sanitizeFileName(n)));
    return [other.folder, folders.foldersBefore.get(to) ?? other.folder].some((f) => names.some((n) => isDerivedName(lower(basename(f)), n)));
  };

  const reconcile = async (id: string, S: NoteState, R: RemoteNote | undefined, base: string, path: string): Promise<boolean> => {
    // A file outside the synced folders (see movedIn) was not scanned.
    const text = renamedAny || !texts.has(path) ? await vault.read(path) : texts.get(path)!;
    // From here on the pass goes on to the end of this note: what it sends is recorded.
    moves.check();
    const srv: Srv = R ?? { title: S.title, content: base, notebook_id: S.notebookId, version: S.version, updated_at: S.baseCapturedAt };
    // A link typed before its target synced goes up as a token now that it resolves, unless that would cost a copy of an untouched
    // file: when nothing may be uploaded, or do-it changed the text too.
    const Lc = (srv.content !== base || refused.has(id) || !canWrite(S.notebookId) ? editedForm : localForm)(text, path, base);
    // A file outside the synced folders sits where its own notebook left it: not a move made in the vault.
    // One the user put there is in the notebook the folder was then, should this run have found that the folder is another's.
    const there = folderNb.get(dirname(path));
    const chosen = S.movedInto !== undefined && treeIds.has(S.movedInto) && dirname(S.movedTo!) === dirname(path) ? S.movedInto : there;
    const nbHere = chosen ?? S.notebookId;
    const name = stem(path);
    const remoteNb = srv.notebook_id !== S.notebookId;
    if (remoteNb && !treeIds.has(srv.notebook_id)) { await drop(id); return false; } // moved to a notebook we do not sync

    const rc = srv.content !== base;
    const rt = srv.title !== S.title;
    const lc = Lc !== base;
    // Do-it's text has all that was typed here: the vault sync brought an older save of another device, or both sides made the
    // same edit. Merging would double or clash with it. With no base ([unsettled]) what was typed is not known.
    const has = Lc === srv.content || (rc && !unsettled(S) && hasEdits(base, Lc, srv.content));
    if (lc && rc && has) data.sharedVault = true;
    // Only a name the user actually changed is a title change: truncated or de-duplicated names are derived.
    const renamedHere = name !== S.title && !isDerivedName(name, sanitizeFileName(S.title), stem(S.path));
    const lt = !rt && renamedHere;
    if (twins(data.notebooks, nbHere, S.notebookId)) S.twin = nbHere;
    else if (S.twin !== nbHere || nbHere === S.notebookId || nbHere === S.movedInto) delete S.twin;
    let ln = !remoteNb && nbHere !== S.notebookId && S.twin !== nbHere;
    const unclear = ln && canWrite(nbHere) && unclearMove(id, S, srv.version, path, nbHere);
    if (unclear) {
      // The vault sync can bring the user's move from another device before that one tells do-it: it gets the time to.
      const now = deps.now().getTime();
      S.unsure = { in: nbHere, at: path, since: S.unsure?.in === nbHere ? S.unsure.since : now };
      // Not with copies around: a move leaves none, and the longer the note's file is open, the likelier two devices take different ones.
      if (!scan.copied.has(id) && Math.abs(now - S.unsure.since) < MOVE_WAIT_MS) return false;
    }
    // The user moved it to that folder, which may be none of that notebook.
    const keptHere = ln && !unclear && canWrite(nbHere) && isUnsure(nbHere);
    if (keptHere) { ln = false; keptFiles[path] = nbHere; }
    // Taken out once, it stays: another device has it there, and the two would move it back and forth for ever.
    if (unclear && S.undone === nbHere) { S.twin = nbHere; ln = false; tell('noticeMoveStays', { file: basename(path), note: id }); }
    // do-it wins when both sides renamed or moved the note; the user hears of the vault change that is dropped.
    if ((rt && renamedHere && !isDerivedName(name, sanitizeFileName(srv.title))) || (remoteNb && nbHere !== S.notebookId && nbHere !== srv.notebook_id && S.twin !== nbHere)) {
      tell('noticeVaultRenameDiscarded', { file: basename(path) });
    }
    if ((lc && !storable(Lc)) || (lt && !storable(name))) { tell('noticeUnstorable', { file: basename(path) }); return false; }
    if ((lc && codePoints(Lc) > NOTE_CONTENT_MAX) || (lt && codePoints(name) > NOTE_TITLE_MAX)) { tell('noticeTooLong', { file: basename(path) }); return false; }

    const wantsUpload = lc || lt || ln;
    const undo = (wantsUpload && !canWrite(S.notebookId)) || refused.has(id);
    // A move into a notebook the user cannot write is undone alone: the content and the title still go up.
    const undoMove = ln && (undo || unclear || !canWrite(nbHere) || refusedMove.has(id));
    const kept = S.kept?.text === text && vault.exists(S.kept.path);
    if (undo && !refused.has(id) && !kept) denied(path);
    const push = !undo;

    const labels = taskLabels(text);
    // The server text is about to replace what the user typed, and a copy on the server needs write access: keep the text as
    // a new file instead. It has no id, so a writable connection uploads it as a new note and a read-only one leaves it alone.
    if (undo && lc && !has && !kept) {
      await needTitles(srv.content, labels); // now, so that a run cut there does not keep the text twice
      const { path: copyPath } = await createFile(dirname(path), sanitizeFileName(`⚠ ${name}`), () => stripDoitId(text));
      S.kept = { path: copyPath, text };
      tell('noticeKeptRefused', { file: basename(path), copy: basename(copyPath) });
    }

    let final = srv.content;
    let copy = false;
    const patch: NotePatch = {};
    if (push && lc) {
      if (!rc) { final = Lc; patch.content = Lc; }
      else if (has) final = srv.content;
      else {
        const m = diff3Merge(base, Lc, srv.content);
        if (m.hasConflicts || codePoints(m.mergedText) > NOTE_CONTENT_MAX) copy = true; else { final = m.mergedText; patch.content = final; }
      }
    }
    if (copy && data.sharedVault && !S.overlap && !unsettled(S)) {
      // Maybe a save of another device that the vault sync has not followed up yet: nothing is sent or written, and the next run decides.
      S.overlap = true;
      return false;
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
      // The notebook the note is in now may not be written: the text stays in a file here instead, and do-it's comes down.
      if (!copyRow) { denied(path); refused.add(id); return true; }
      if (!copyCounted.has(copyRow.id)) { copyCounted.add(copyRow.id); report.pushed++; report.conflicts++; }
      copyLinked = await linkTasks(copyRow.id, '', Lc);
    }

    let version = srv.version;
    let stamped = srv.updated_at;
    if (Object.keys(patch).length > 0) {
      if (patch.content !== undefined) { S.sent = Lc; if (rc) S.onto = srv.content; else delete S.onto; }
      const res = await api.patchNote(id, srv.version, patch);
      delete S.sent;
      delete S.onto;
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
    if (undoMove && !undo && !unclear) tell(lc || lt ? 'noticeMovedBackViewer' : 'noticeMovedBackViewerOnly', { file: basename(path) });

    // One whose file an earlier run left with no state is adopted by its id. One changed in do-it before its file could be
    // written comes down as it is now; one trashed there stays there.
    if (copyRow && copyRow.deleted_at === null && data.notes[copyRow.id] === undefined && !loc.has(copyRow.id) && !isBlocked(copyRow.id)) {
      const copyId = copyRow.id;
      if (copyRow.content !== Lc || copyRow.notebook_id !== srv.notebook_id) await writeNew(copyId, copyRow);
      else {
        const { path: copyPath } = await createFile(nbFolder(srv.notebook_id), sanitizeFileName(copyRow.title), () => withDoitId(text, copyId));
        await bases.set(copyId, Lc);
        data.notes[copyId] = {
          path: moves.at(copyPath), baseCapturedAt: copyRow.updated_at, title: copyRow.title, version: copyRow.version, notebookId: copyRow.notebook_id, trashed: false,
          ...(copyLinked ? {} : { linksPending: true }),
        };
        setPath(copyId, copyPath);
      }
      tell('noticeConflict', { title: S.title });
    }

    path = moves.at(path);
    const pullTitle = rt || (undo && lt);
    const dir = remoteNb || undoMove || (chosen !== there && !keptHere) ? nbFolder(nbFinal) : dirname(path);
    // A file named exactly as the old title ("Trip (2025)", now "Trip") only looks de-duplicated.
    const want = pullTitle && (name === sanitizeFileName(S.title) || !isDerivedName(name, sanitizeFileName(title))) ? sanitizeFileName(title) : name;
    const target = join(dir, `${uniqueName(want, (n) => lower(join(dir, `${n}.md`)) !== lower(path) && taken(join(dir, `${n}.md`)))}.md`);
    let cur = path;
    let touched = false;
    if (final !== Lc) await needTitles(final, labels);
    // Only once the file is out of that folder: one the vault refused to move is moved by the next run.
    const undoUnclear = unclear && ln;
    const markUndone = () => { S.undone = nbHere; if (!undo) tell('noticeMoveUnclear', { file: basename(path), note: id }); };
    const followFile = () => {
      cur = moves.at(cur);
      if (cur !== S.path) { rememberName(id, S, S.path); S.path = cur; }
      // The file is in this notebook's folder now: with the state left on the old one, a file deleted next would read as moved away.
      enter(S, nbFinal);
      if (undoUnclear) markUndone();
    };
    try {
      if (target !== path) {
        await ensureFolder(dir);
        // A vault that renamed the file and then threw has renamed it.
        await vault.rename(path, target).catch((e: unknown) => { if (vault.exists(path) || !vault.exists(target)) throw e; });
        release(path);
        reserve(target);
        renameKept(data, path, target);
        renamedAny = true;
        // The user may have typed links to the name the file had here, which no upload has recorded.
        if (lower(path) !== lower(S.path)) rememberName(id, S, path);
        setPath(id, target);
        cur = target;
        touched = true;
      }
      if (final !== Lc) {
        const next = withDoitId(toVault(final, ctxFor(cur, '', labels)), id);
        if (!(await vault.writeIf(cur, text, next))) {
          // Typed into since the scan. What was typed before it is safe, so it is the base now (below), as after a refused write: the
          // next run reads the row again and merges only the new typing (a base moved to the merged text would read the remote half as a local deletion).
          throw new VaultError(cur, true, 'typed into meanwhile');
        }
        written.set(id, { content: final, text: next, labels });
        touched = true;
      }
    } catch (e) {
      if (!(e instanceof VaultError)) throw e;
      if (cur !== path) followFile();
      // What the user typed is safe by now in do-it, so it is the base until the file can be written: uploaded or copied once, and
      // the next run (which reads the row again) only brings do-it's text down. Text kept in a `⚠` file stays an edit: the user
      // can delete that file, and the next run must then keep the text again before it replaces the one here.
      if (lc && !undo) { await bases.set(id, Lc); S.baseCapturedAt = stamped; }
      throw e;
    }
    if (touched) report.pulled++;

    if (final !== base) await bases.set(id, final);
    cur = moves.at(cur);
    if (lower(cur) !== lower(S.path)) rememberName(id, S, S.path);
    enter(S, nbFinal);
    Object.assign(S, { path: cur, baseCapturedAt: stamped, title, version, trashed: false });
    if (undoUnclear) markUndone();
    // One the user made while this note was on its way is the next run's.
    if (S.movedTo === scan.movedTo.get(id) || S.movedTo === cur) {
      if (!keptHere) { delete S.movedTo; delete S.movedInto; }
      // Renamed while Obsidian was closed: the next event names the file it is by now.
      else if (S.movedTo !== undefined && dirname(S.movedTo) === dirname(cur)) S.movedTo = cur;
    }
    delete S.unsure;
    delete S.guess;
    delete S.overlap;
    delete S.kept;
    return false;
  };

  // The file of a trashed note is back (undeleted in the vault, or taken out of Obsidian's trash): the note comes back too.
  const restore = async (id: string, S: NoteState, R: RemoteNote, path: string): Promise<boolean> => {
    // Its own notebook was deleted, or is not synced: it goes to that of the folder the file is in.
    const to = treeIds.has(R.notebook_id) ? undefined : folderNb.get(dirname(path));
    if (!canWrite(S.notebookId) || (to !== undefined && !canWrite(to))) { denied(path); await drop(id); return false; } // keep the file; it is no longer tracked
    // Nobody can tell the user's hand from a late file of another device, so other people do not get to read it by that.
    if (to !== undefined && isShared(to)) {
      keepTrashed(id, R, path, await textHash(await vault.read(path)), await copiesOf(id, path));
      tell('noticeTrashedFile', { file: basename(path) });
      return false;
    }
    const res = await api.patchNote(id, R.version, { deleted_at: null, ...(to === undefined ? {} : { notebook_id: to }) });
    if (res === 'stale') { await refresh(id); return true; }
    if (res === 'refused') { denied(path); await drop(id); return false; }
    if (res === 'missing') { markMissing(S); return false; }
    report.pushed++;
    // The version stays: do-it's text may differ from the base, and the row has to be read again if this ends early.
    S.trashed = false;
    revived.add(id);
    if (to !== undefined) S.notebookId = to;
    delete S.copies;
    remote.set(id, res);
    return reconcile(id, S, res, (await bases.get(id)) ?? '', path);
  };

  // Moved in do-it out of an unticked notebook into a ticked one: its file, left in the unticked folder, comes along and is
  // reconciled as when that notebook is ticked again; with no file left anywhere, the note is written anew.
  const movedIn = async (id: string, S: NoteState, R: RemoteNote, base: string): Promise<boolean> => {
    const at = idPaths?.get(S.path) === id ? S.path : idPathOf.get(id) ?? (await pathsOutsideSynced()).get(id);
    moves.check();
    if (at === undefined) { await writeNew(id, R); return false; }
    return reconcile(id, S, R, base, at);
  };

  async function syncNoteOnce(id: string): Promise<boolean> {
    const S = data.notes[id];
    const R = remote.get(id);
    if (R?.is_template) return false;
    // An upload whose answer never came: when do-it's text has it already, what was typed then is the base now, or merging it
    // with itself could double it. Its task links were never sent either.
    if (S?.sent !== undefined && R) {
      const { sent, onto } = S;
      const before = (await bases.get(id)) ?? '';
      delete S.sent;
      delete S.onto;
      // What went up was the merge with do-it's text: next to its lines the typed ones may have other neighbours than in the file.
      const merged = () => onto !== undefined && hasEdits(onto, diff3Merge(before, sent, onto).mergedText, R.content);
      if (R.content === sent || hasEdits(before, sent, R.content) || merged()) {
        await bases.set(id, sent);
        if (canWrite(R.notebook_id)) await syncLinks(id, S, before, sent);
      }
    }
    moves.check();
    const path = loc.get(id);
    if (path !== undefined && (!S || unsettled(S))) return adopt(id, R, path);
    if (!S) {
      if (R && R.deleted_at === null && treeIds.has(R.notebook_id)) await writeNew(id, R);
      return false;
    }
    // The file of a trashed note in a synced folder brings the note back, whatever became of its notebook.
    if (!treeIds.has(S.notebookId) && !(R && treeIds.has(R.notebook_id)) && !(S.trashed && path !== undefined && (!R || R.deleted_at))) {
      // The notebook was deleted in do-it under a ticked folder: its notes arrive trashed. Anything else is an unticked branch.
      if (R?.deleted_at && !S.trashed && byId.get(S.notebookId)?.deleted_at && (data.syncedNotebooks.includes(S.notebookId) || data.unappliedRows?.includes(id)) && coversFolder(selection, dirname(S.path))) await trashRemote(id, S, R, path);
      // Put into a synced folder, moved or copied: which notebook the user means for it is theirs to say. A file do-it's own move left behind is silent.
      else if (path !== undefined && !S.trashed && !R?.deleted_at && lower(dirname(path)) !== lower(dirname(S.path))) {
        if (!data.notifiedUnticked?.includes(id)) tell('noticeNotebookNotTicked', { file: basename(path) });
        unticked.add(id);
      }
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
    const wasTrashed = S.trashed;
    if (S.trashed) {
      if (!R) return false;
      // Restored in do-it. Until its file is written the state stays trashed, or the missing file would read as a delete.
      if (path === undefined) { await writeNew(id, R); return false; }
      S.trashed = false;
      delete S.missing;
      delete S.copies;
    }
    const base = (await bases.get(id)) ?? '';
    // Another file than the one it had may be an older copy the vault sync brought: compared as on a device with no state.
    if (wasTrashed && path !== undefined && path !== S.path && editedForm(texts.get(path)!, path, base) !== base) {
      moves.check();
      await drop(id);
      return adopt(id, R, path);
    }
    if (path === undefined && R && !treeIds.has(S.notebookId)) return movedIn(id, S, R, base);
    return path === undefined ? gone(id, S, R, base) : reconcile(id, S, R, base, path);
  }

  // A stale write means the row moved on: re-read it and decide again (three tries, then the next run repairs it).
  const syncNote = async (id: string) => {
    for (let i = 0; i < 3; i++) {
      if (!(await syncNoteOnce(id))) return;
      moves.check();
    }
  };

  // A live row in the tree whose state is still on an unticked notebook: whatever branch ran, the move did not land.
  const noteIfStuck = (id: string) => {
    const S = data.notes[id];
    const R = remote.get(id);
    if (S && !S.trashed && R && R.deleted_at === null && treeIds.has(R.notebook_id) && !treeIds.has(S.notebookId)) movedInPending.add(id);
  };

  // A row newer than the state that no branch applied is read again by id until it is, since the cursor moves past it.
  // One whose state is on an unticked notebook is noteIfStuck's, or comes with the full fetch when that notebook is ticked.
  const noteIfUnapplied = (id: string) => {
    const S = data.notes[id];
    const R = remote.get(id);
    if (S && R && !R.is_template && !S.missing && S.version < R.version && (treeIds.has(S.notebookId) || trashFailed.has(id))) unapplied.add(id);
  };

  // New files get their ids, and a place in the link map, before anything is rendered or uploaded, so links between them resolve.
  const staged: [string, string][] = [];
  for (const p of brandNew) {
    moves.check();
    if (ownCut(p) || !canInsert(p)) continue;
    const id = newId();
    // The id goes into the file first, so a run that dies after the insert finds the note instead of creating another.
    const pending = (data.pendingNotes ??= {});
    pending[id] = p;
    await attempt(async () => {
      if (!(await stamp(p, id))) return;
      setPath(id, p);
      staged.push([p, id]);
    });
    if (idAt.get(p) !== id) delete pending[id]; // refused, or typed into meanwhile
  }
  // After the new files got their ids: one may have taken the name of a deleted file.
  if (idPaths !== null) {
    const tracked = new Map<string, number>();
    const lost = new Map<string, string[]>();
    let live = 0;
    for (const [id, S] of Object.entries(data.notes)) {
      if (S.trashed || !treeIds.has(S.notebookId) || !data.syncedNotebooks.includes(S.notebookId)) continue;
      live++;
      tracked.set(S.notebookId, (tracked.get(S.notebookId) ?? 0) + 1);
      if (loc.has(id) || !left(id, S) || foundIn(idPathOf, id, S) !== undefined || remote.get(id)?.deleted_at || confirmed.has(id)) continue;
      lost.set(S.notebookId, [...(lost.get(S.notebookId) ?? []), id]);
    }
    const total = [...lost.values()].reduce((n, l) => n + l.length, 0);
    const runWide = total > MASS_DELETE_MIN && total * 2 > live;
    // One held stays held until it is confirmed: the new files that took the names would tip the balance at the next run.
    const heldBefore = new Set(data.heldDeletes);
    for (const [nbId, l] of lost) {
      const all = runWide || (l.length > MASS_DELETE_MIN && l.length * 2 > tracked.get(nbId)!);
      for (const id of l) if (all || heldBefore.has(id)) hold.add(id);
    }
  }
  const ids = new Set([...Object.keys(data.notes), ...remote.keys(), ...loc.keys()]);
  const unapplied = new Set<string>();
  const unticked = new Set<string>();
  const isBlocked = (id: string) => held.has(id) || !loc.has(id) && [data.notes[id]?.path, idPathOf.get(id)].some((p) => p !== undefined && blocked.has(p));
  for (const id of [...ids].sort()) {
    checkStopped(deps);
    moves.check();
    const waits = isBlocked(id);
    if (waits || !(await attempt(() => syncNote(id)))) {
      // The cursor passes this row, so it is read by id until it lands; saved at once, since the run may still end early. Below
      // any version, the state takes the row even when only this device is behind.
      unapplied.add(id);
      data.unappliedRows = [...new Set([...(data.unappliedRows ?? []), id])];
      if (!waits && data.notes[id]) data.notes[id].version = 0;
    }
    noteIfStuck(id);
    noteIfUnapplied(id);
  }
  // Saved now: if Obsidian is killed later in the run and the note restored in do-it, its missing file would read as a delete.
  if (trashedHere) await deps.persist?.();
  for (const [p, id] of staged) { checkStopped(deps); moves.check(); await insertLocal(p, id); }
  moves.check();
  // A disk that is full or a vault that is gone fails for every file: one notice, and only for files that did not fail last time.
  const news = [...failed].filter((p) => !data.failedFiles?.includes(p));
  if (news.length === 1) tell('noticeFileFailed', { file: basename(news[0]!) });
  else if (news.length > 1) tell('noticeFilesFailed', { file: basename(news[0]!), count: String(news.length) });
  if (failed.size > 0) data.failedFiles = [...failed]; else delete data.failedFiles;
  const newlyKept = Object.keys(keptFiles).filter((p) => !data.keptFiles?.[p]);
  for (const [one, many, isMove] of [['noticeFolderUnsure', 'noticeFoldersUnsure', false], ['noticeMoveUnsure', 'noticeMovesUnsure', true]] as const) {
    const of = newlyKept.filter((p) => isKeptMove(data, p, keptFiles[p]!) === isMove);
    if (of.length === 1) tell(one, { file: basename(of[0]!), folder: nbFolder(keptFiles[of[0]!]!) });
    else if (of.length > 1) tell(many, { file: basename(of[0]!), count: String(of.length) });
  }
  if (Object.keys(keptFiles).length > 0) data.keptFiles = keptFiles; else delete data.keptFiles;
  for (const [nbId, s] of Object.entries(data.notebooks)) {
    if (!isShared(nbId)) { delete s.away; continue; }
    const at = (p: string) => (texts.has(p) ? readDoitId(texts.get(p)!) : null);
    const strange = [...texts.keys()].flatMap((p) => { const n = data.notes[at(p) ?? '']; return n && isUnder(p, s.folder) && vault.exists(p) && !isUnder(n.path, s.folder) ? [at(p)!] : []; });
    const missing = Object.entries(data.notes).flatMap(([id, n]) => (!n.trashed && isUnder(n.path, s.folder) && (texts.has(n.path) ? at(n.path) !== id : !vault.exists(n.path)) ? [id] : []));
    if (strange.length + missing.length > 0) s.away = [...strange, ...missing]; else delete s.away;
  }
  for (const p of Object.keys(halfMade)) {
    moves.check();
    // Its note got a file elsewhere meanwhile (a new title or notebook in do-it), or gets none (trashed, or moved to an unticked
    // notebook): nothing will finish this one. Its folder may not sync any more, so it is read here.
    const note = readDoitId(halfMade[p]!);
    if (note !== null && data.notes[note]?.path !== p && !unapplied.has(note) && !failed.has(p) && !blocked.has(p)) {
      await attempt(async () => { if (isCut(data, p, await vault.read(p))) await vault.trash(p); });
    }
    if (!vault.exists(p) && !failed.has(p)) { delete halfMade[p]; continue; }
    const id = readDoitId(texts.get(p) ?? '');
    const waits = failed.has(p) || ownCut(p) || (id !== null && data.notes[id] !== undefined && unsettled(data.notes[id]));
    if (!waits) delete halfMade[p];
  }
  if (Object.keys(halfMade).length === 0) delete data.halfMade;
  data.movedInPending = [...movedInPending];
  if (unticked.size > 0) data.notifiedUnticked = [...unticked]; else delete data.notifiedUnticked;
  // Synced again: its own state says where it is.
  for (const id of Object.keys(data.forgottenNotes ?? {})) if (data.notes[id]) delete data.forgottenNotes![id];
  if (unapplied.size > 0) data.unappliedRows = [...unapplied]; else delete data.unappliedRows;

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
  for (const [id, { content, text: was, labels }] of written) {
    moves.check();
    const p = pathOf.get(id);
    if (p === undefined || idsIn(content, 'note').size === 0) continue;
    const text = withDoitId(toVault(content, ctxFor(p, '', labels)), id);
    // A refusal costs nothing: the link stays in its doit:// form, which works too.
    if (was !== text) await vault.writeIf(p, was, text).catch((e: unknown) => { if (!(e instanceof VaultError)) throw e; });
  }
}

/**
 * A pair whose notebook do-it shows deleted never syncs again, and the settings show its folder unticked, so it could not be
 * removed there: it goes once the run has handled its notes. Only a notebook row read as deleted counts; one missing from the
 * list may only be hidden for now.
 */
function dropDeletedPairs({ selection, liveSelection, data }: SyncDeps, byId: Map<string, RemoteNotebook>): void {
  const gone = selection.pairs.flatMap((p) => (p.notebookId !== null && byId.get(p.notebookId)?.deleted_at ? [p.notebookId] : []));
  if (gone.length === 0) return;
  const live = liveSelection?.();
  for (const sel of live && live !== selection ? [selection, live] : [selection]) {
    Object.assign(sel, dropPairs(sel, gone));
  }
  // With no pair left the next run may stop before it could let the folder go, and the settings would offer it no destination.
  // dropPairs leaves the folder unticked when a pair above covers it, so an untouched leftover never comes back as a notebook.
  for (const id of gone) if (!awaitsTrash(data, id)) delete data.notebooks[id];
}

export async function runSync(given: SyncDeps): Promise<SyncReport> {
  const deps: SyncDeps = { ...given, vault: guarded(given.vault) };
  const { selection, data } = deps;
  const report: SyncReport = { pulled: 0, pushed: 0, conflicts: 0 };
  // Nothing synced, so nothing counts as synced in the previous run (the delete guard, the full fetch of a returning branch).
  if (selection.pairs.length === 0) { data.syncedNotebooks = []; return report; }

  const told = new Set<string>();
  const later: Notice[] = [];
  deps.notify = (n) => { if (n.key in MOVE_NOTICES) later.push(n); else given.notify(n); };
  try {
    for (let pass = 1; ; pass++) {
      try {
        await runPass(deps, report, told);
        return report;
      } catch (e) {
        if (!(e instanceof FolderMoved)) throw e;
        if (pass === MAX_PASSES) return report;
      }
    }
  } finally {
    for (const [one, many] of Object.entries(MOVE_NOTICES)) {
      const of = later.filter((n) => n.key === one);
      if (of.length > 1) given.notify({ key: many, params: { file: of[0]!.params!.file!, count: String(of.length) } }); else of.forEach(given.notify);
    }
  }
}

/**
 * One pass over the vault and do-it. A folder the user renames or moves meanwhile is rebased in the selection and the state at once,
 * but the pass read its paths before that: it finishes the note it is at and ends with FolderMoved.
 */
async function runPass(deps: SyncDeps, report: SyncReport, told: Set<string>): Promise<void> {
  const { selection, data } = deps;
  const renames: [string, string][] = [];
  const own: [string, string][] = [];
  const moves: Moves = {
    at: (path) => renames.reduce((p, [from, to]) => rebase(p, from, to), path),
    any: () => renames.length > 0,
    check: () => { if (renames.length > 0) throw new FolderMoved(); },
    own: (from, to) => { own.push([from, to]); },
  };
  let c: Ctx | undefined;
  const stop = followRebases(data, (from, to, byUser) => {
    if (byUser && !own.some(([f, t]) => isUnder(from, f) && rebase(from, f, t) === to)) renames.push([from, to]);
    // The plugin replaces its selection object when the user applies one, so the rebase may have reached another object than this run reads.
    Object.assign(selection, renameFolder(selection, from, to));
    const live = deps.liveSelection?.();
    if (live && live !== selection) Object.assign(live, renameFolder(live, from, to));
    if (!c) return;
    // Also for the plugin's own moves, after which the pass goes on.
    for (const n of c.tree) { n.folder = rebase(n.folder, from, to); n.rootFolder = rebase(n.rootFolder, from, to); n.parentFolder = rebase(n.parentFolder, from, to); }
    c.plan = planSelection(selection, c.notebooks, data);
  });
  try {
    await checkTakenOver(deps.vault, deps.bases, data, selection);
    c = await openRun(deps, report, moves, told);
    moves.check();
    const rem = await fetchRemote(c);
    checkStopped(deps);
    moves.check();
    const folders = await syncFolders(c, rem);
    checkStopped(deps);
    const scan = await scanLocal(c, rem, folders);
    checkStopped(deps);
    await syncNotes(c, rem, folders, scan);
    dropDeletedPairs(deps, c.byId);
    for (const s of Object.values(data.notebooks)) if (deps.vault.exists(s.folder)) delete s.gone; else s.gone = true;

    if (rem.last) data.cursor = rem.last;
    data.syncedNotebooks = [...c.treeIds];
    data.lastSync = deps.now().toISOString();
    for (const { nb } of c.tree) if (data.notebooks[nb.id] && c.isShared(nb.id)) watched.add(data.notebooks[nb.id]!);
  } catch (e) {
    // A file at its old path cannot be read.
    if (e instanceof VaultError) moves.check();
    throw e;
  } finally { stop(); }
}
