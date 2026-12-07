import type { RemoteNotebook } from './api';
import { NOTEBOOK_MAX_DEPTH } from './limits';
import { sanitizeFileName, uniqueName } from './fileNames';
import { dirname, isUnder, join, lower } from './paths';
import { liveChildren, liveIds, visibleParent } from './roots';
import type { Selection } from './selection';
import type { NotebookState, SyncData } from './state';

/** Levels from a notebook down through its subtree (a leaf is 1), tombstones included like the server's guard. */
export function heightOf(id: string, notebooks: RemoteNotebook[]): number {
  let level = new Set([id]);
  let height = 0;
  while (level.size > 0 && height <= NOTEBOOK_MAX_DEPTH) {
    height++;
    level = new Set(notebooks.filter((n) => n.parent_id !== null && level.has(n.parent_id)).map((n) => n.id));
  }
  return height;
}

export interface TreeNode {
  nb: RemoteNotebook;
  /** Tree parent (null for a pair root and for a top-level notebook under a top-level pair). */
  parentId: string | null;
  /** Folder of the tree parent (the pair folder for a top-level pair's children). */
  parentFolder: string;
  rootFolder: string;
  /** Planned folder: the stored one while its placement is unchanged, else a free sanitized name. */
  folder: string;
  root: boolean;
  depth: number;
}

export const byOrder = (a: RemoteNotebook, b: RemoteNotebook) => (a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : a.id < b.id ? -1 : 1);

/** Depth of a notebook (top level = 1), following parents through the readable notebooks (Trash included, as the server counts). */
export function depthOf(id: string, byId: Map<string, RemoteNotebook>): number {
  let depth = 1;
  for (let cur = byId.get(id); cur && visibleParent(cur, byId) !== null && depth <= NOTEBOOK_MAX_DEPTH + 1; cur = byId.get(cur.parent_id!)) depth++;
  return depth;
}

/** What a selection syncs: the one place the engine, the preview and both settings trees read ticks from. */
export interface Plan {
  /** The notebooks it syncs, parents before children. */
  tree: TreeNode[];
  /** Notebooks a pair covers but an exclusion keeps out, where they would go (only the top of each excluded branch). */
  dropped: TreeNode[];
  /** Synced notebooks that start over because the selection now puts them somewhere else, with their subtrees. */
  restarted: Set<string>;
  /** Pair folders that cannot sync: left behind, or holding another notebook's synced files. */
  blocked: string[];
  notebookTicked: (id: string) => boolean;
  /** True when the folder's files sync: a synced notebook's folder, a top-level pair's folder, or a new folder inside a ticked one. */
  folderTicked: (folder: string) => boolean;
  /** A folder left behind by a notebook that moved (or will move with this selection): it never syncs again. */
  retired: (folder: string) => boolean;
  /** The notebook whose synced files the folder holds, if any. */
  ownerOf: (folder: string) => string | null;
}

/**
 * Plans [sel]. Exclusions only apply below a pair's root, so ticking a folder inside an unticked one still works. A notebook
 * keeps its stored folder only while the selection places it the same way (same parent folder, or root of the same pair):
 * otherwise a mismatch between its folder and its name or parent would read as a rename or move in the vault.
 */
export function planSelection(sel: Selection, notebooks: RemoteNotebook[], data: SyncData): Plan {
  const first = walk(sel, notebooks, data.notebooks, data.retiredFolders ?? []);
  const restarted = new Set<string>();
  for (const n of first.tree) {
    const stored = data.notebooks[n.nb.id];
    if ((stored && lower(stored.folder) !== lower(n.folder)) || (n.parentId !== null && restarted.has(n.parentId))) restarted.add(n.nb.id);
  }
  if (restarted.size === 0) return first;
  // Their old folders keep their files but never sync again; plan as if the engine had already let them go.
  const states = Object.fromEntries(Object.entries(data.notebooks).filter(([id]) => !restarted.has(id)));
  const left = [...restarted].flatMap((id) => (data.notebooks[id] ? [lower(data.notebooks[id].folder)] : []));
  return { ...walk(sel, notebooks, states, [...(data.retiredFolders ?? []), ...left]), restarted };
}

function walk(sel: Selection, notebooks: RemoteNotebook[], states: Record<string, NotebookState>, retiredList: string[]): Plan {
  const byId = new Map(notebooks.map((n) => [n.id, n]));
  const retired = (folder: string) => retiredList.some((r) => isUnder(lower(folder), r));
  const owners = new Map(Object.entries(states).map(([id, s]) => [s.folder, id]));
  const ownerOf = (folder: string) => owners.get(folder) ?? null;
  // A notebook that roots a pair of its own goes only to that pair's folder, never also under a pair that covers its parent.
  const roots = new Set(sel.pairs.flatMap((p) => (p.notebookId === null ? [] : [p.notebookId])));
  const live = liveIds(notebooks);
  const children = liveChildren(notebooks);
  const kids = (parent: string | null) => children(parent).filter((n) => !roots.has(n.id)).sort(byOrder);
  const pairAt = new Set(sel.pairs.map((p) => p.folder));
  // Lower-cased path -> the notebook planned or stored there ('' for a pair folder).
  const claimed = new Map<string, string>([...sel.pairs.map((p): [string, string] => [lower(p.folder), '']), ...[...owners].map(([f, id]): [string, string] => [lower(f), id])]);
  const taken = (path: string, self: string) => { const by = claimed.get(lower(path)); return (by !== undefined && by !== self) || retired(path); };
  const excludedFolder = (folder: string, rootFolder: string) =>
    sel.excludedFolders.some((e) => lower(e) !== lower(rootFolder) && isUnder(lower(e), lower(rootFolder)) && isUnder(lower(folder), lower(e)));
  const seen = new Set<string>();
  const tree: TreeNode[] = [];
  const dropped: TreeNode[] = [];
  const blocked: string[] = [];

  const add = (nb: RemoteNotebook, parentId: string | null, parentFolder: string, rootFolder: string, root: boolean): void => {
    if (seen.has(nb.id)) return;
    const s = states[nb.id];
    // Moved in do-it (its parent changed): the folder follows the notebook, even into another pair.
    const placed = s !== undefined && s.parentFolder !== null &&
      (s.parentFolder === undefined || lower(s.parentFolder) === lower(parentFolder) || visibleParent(nb, live) !== s.parentId) &&
      sel.pairs.some((p) => isUnder(s.folder, p.folder));
    const named = root
      ? rootFolder
      : placed ? s.folder : join(parentFolder, uniqueName(sanitizeFileName(nb.name), (n) => taken(join(parentFolder, n), nb.id)));
    // The stored spelling is the vault's: a folder adopted by a name that differs only by case stays the one that exists.
    const folder = s !== undefined && lower(s.folder) === lower(named) ? s.folder : named;
    seen.add(nb.id);
    claimed.set(lower(folder), nb.id);
    const node = { nb, parentId, parentFolder, rootFolder, folder, root, depth: depthOf(nb.id, byId) };
    if (!root && (sel.excludedNotebooks.includes(nb.id) || excludedFolder(folder, rootFolder))) { dropped.push(node); return; }
    tree.push(node);
    for (const child of kids(nb.id)) add(child, nb.id, folder, rootFolder, false);
  };

  for (const pair of sel.pairs) {
    const owner = ownerOf(pair.folder);
    if (retired(pair.folder) || (owner !== null && owner !== pair.notebookId)) { blocked.push(pair.folder); continue; }
    if (pair.notebookId === null) {
      for (const nb of kids(null)) add(nb, null, pair.folder, pair.folder, false);
    } else {
      const nb = byId.get(pair.notebookId);
      if (nb && nb.deleted_at === null) add(nb, null, '', pair.folder, true);
    }
  }

  const treeIds = new Set(tree.map((n) => n.nb.id));
  const treeAt = new Set(tree.map((n) => n.folder));
  const topRoots = new Set(sel.pairs.filter((p) => p.notebookId === null && !blocked.includes(p.folder)).map((p) => p.folder));
  const droppedAt = new Set(dropped.map((n) => n.folder));
  const excludedAt = new Set(sel.excludedFolders);
  const folderTicked = (folder: string): boolean => {
    if (retired(folder)) return false;
    if (treeAt.has(folder) || topRoots.has(folder)) return true;
    if (owners.has(folder) || pairAt.has(folder) || droppedAt.has(folder) || excludedAt.has(folder)) return false;
    const parent = dirname(folder);
    return parent !== '' && folderTicked(parent);
  };
  return { tree, dropped, restarted: new Set(), blocked, notebookTicked: (id) => treeIds.has(id), folderTicked, retired, ownerOf };
}
