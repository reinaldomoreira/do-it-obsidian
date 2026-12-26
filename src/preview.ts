import { readDoitId } from './frontmatter';
import { NOTEBOOK_MAX_DEPTH } from './limits';
import { byDepthThenName, dirname, join } from './paths';
import type { Selection } from './selection';
import type { RemoteNotebook } from './api';
import type { SyncData } from './state';
import { caseVariant, roleOf, type SyncDeps } from './sync';
import { planSelection } from './tree';

export interface Preview { down: number; up: number; refused: { path: string; reason: 'depth' | 'shared' | 'loose' }[] }

/** What ticking [next] would add to the current selection. Read-only: it writes neither the vault nor do-it.
 *  [opts.pendingNotebook] is a notebook [next] pairs with that is not created yet; [opts.after] is the state the sync starts
 *  with, when applying [next] also forgets notes (see removePair): their files count wherever they sync. */
export async function previewSelection(deps: Omit<SyncDeps, 'notify'>, next: Selection, opts?: { pendingNotebook?: RemoteNotebook; after?: SyncData }): Promise<Preview> {
  const { api, vault, data: before, selection } = deps;
  const data = opts?.after ?? before;
  const me = api.userId();
  const writable = await api.grantWritable();
  const listed = await api.listNotebooks();
  const memberships = await api.listMemberships(listed.map((n) => n.id));
  const notebooks = [...listed, ...(opts?.pendingNotebook ? [opts.pendingNotebook] : [])];

  const now = planSelection(selection, notebooks, before);
  const plan = planSelection(next, notebooks, data);
  const current = new Set(now.tree.map((n) => n.nb.id));
  const { tree, restarted } = plan;
  // A notebook that starts over somewhere else downloads all its notes again.
  const added = tree.filter((n) => !current.has(n.nb.id) || restarted.has(n.nb.id)).map((n) => n.nb.id);
  const rows = added.length > 0 ? await api.noteHeadsIn(added) : [];
  const down = rows.filter((r) => r.deleted_at === null && !r.is_template && (data.notes[r.id] === undefined || restarted.has(r.notebook_id))).length;

  // Keyed by the folder a run will use: an existing one that differs only by case is adopted where the file system treats it as the same.
  const spelled = async (folder: string) => {
    let cur = '';
    for (const part of folder.split('/')) {
      cur = join(cur, part);
      if (!vault.exists(cur)) cur = (await caseVariant(vault, cur)) ?? cur;
    }
    return cur;
  };
  const nodeAt = new Map(await Promise.all(tree.map(async (n) => [await spelled(n.folder), n] as const)));
  const nullRoots = new Set(next.pairs.filter((p) => p.notebookId === null).map((p) => p.folder));
  const files = vault.markdownFiles();
  const depthAt = new Map<string, number>();
  const bad = new Set<string>();
  const refused: Preview['refused'] = [];
  let up = 0;
  // The files of each id this device does not track: they go up too when do-it does not know the id either.
  const untracked = new Map<string, string[]>();
  const lost = Object.entries(before.notes).filter(([id]) => data.notes[id] === undefined).map(([id, s]) => ({ id, s }));
  const lostIds = new Set(lost.flatMap(({ id, s }) => [id, s.carries ?? id]));
  const lostPaths = new Set(lost.map(({ s }) => s.path));
  const forgotten = new Set<string>();
  if (lost.length > 0) for (const p of files) {
    if (!now.folderTicked(dirname(p))) continue;
    const id = readDoitId(await vault.cachedRead(p));
    if (id === null ? lostPaths.has(p) : lostIds.has(id)) forgotten.add(p);
  }
  const forgottenIn = new Set([...forgotten].map(dirname));

  const covered = vault.folders()
    .filter((f) => plan.folderTicked(f) && (!now.folderTicked(f) || forgottenIn.has(f)))
    .sort(byDepthThenName);
  for (const folder of covered) {
    const here = files.filter((p) => dirname(p) === folder && (!now.folderTicked(folder) || forgotten.has(p)));
    if (nullRoots.has(folder)) {
      // do-it notes need a notebook, so files directly in a top-level pair's folder are not synced.
      refused.push(...here.map((path) => ({ path, reason: 'loose' as const })));
      continue;
    }
    const node = nodeAt.get(folder);
    let canUpload = writable;
    if (node) {
      canUpload = writable && roleOf(node.nb, me, memberships) !== 'viewer';
    } else {
      const pk = dirname(folder);
      if (bad.has(pk)) { bad.add(folder); continue; }
      const parent = nodeAt.get(pk);
      const parentDepth = parent?.depth ?? depthAt.get(pk) ?? (nullRoots.has(pk) ? 0 : undefined);
      if (parentDepth === undefined) continue;
      const reason = parentDepth + 1 > NOTEBOOK_MAX_DEPTH ? 'depth' : parent && parent.nb.owner_id !== me ? 'shared' : null;
      if (reason) { refused.push({ path: folder, reason }); bad.add(folder); continue; }
      depthAt.set(folder, parentDepth + 1);
    }
    if (canUpload) for (const p of here) {
      const id = readDoitId(await vault.cachedRead(p));
      if (id === null) up++;
      else if (data.notes[id] === undefined) untracked.set(id, [...(untracked.get(id) ?? []), p]);
    }
  }
  const onServer = new Set(rows.map((r) => r.id));
  const ask = [...untracked.keys()].filter((id) => !onServer.has(id));
  if (ask.length > 0) for (const r of await api.notesByIds(ask)) onServer.add(r.id);
  for (const [id, paths] of untracked) {
    if (!onServer.has(id)) up++;
    // As the sync does with files of one id: the first is the note, and each other whose text differs becomes a new one.
    const [first, ...copies] = await Promise.all(paths.sort().map((p) => vault.cachedRead(p)));
    up += copies.filter((text) => text !== first).length;
  }
  return { down, up, refused };
}
