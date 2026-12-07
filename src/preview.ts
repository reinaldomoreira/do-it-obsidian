import { readDoitId } from './frontmatter';
import { NOTEBOOK_MAX_DEPTH } from './limits';
import { byDepthThenName, dirname, join } from './paths';
import type { Selection } from './selection';
import type { RemoteNotebook } from './api';
import { caseVariant, roleOf, type SyncDeps } from './sync';
import { planSelection } from './tree';

export interface Preview { down: number; up: number; refused: { path: string; reason: 'depth' | 'shared' | 'loose' }[] }

/** What ticking [next] would add to the current selection. Read-only: it writes neither the vault nor do-it.
 *  [opts.pendingNotebook] is a notebook [next] pairs with that is not created yet. */
export async function previewSelection(deps: Omit<SyncDeps, 'notify'>, next: Selection, opts?: { pendingNotebook?: RemoteNotebook }): Promise<Preview> {
  const { api, vault, data, selection } = deps;
  const me = api.userId();
  const writable = await api.grantWritable();
  const notebooks = [...(await api.listNotebooks()), ...(opts?.pendingNotebook ? [opts.pendingNotebook] : [])];
  const memberships = await api.listMemberships();

  const now = planSelection(selection, notebooks, data);
  const plan = planSelection(next, notebooks, data);
  const current = new Set(now.tree.map((n) => n.nb.id));
  const { tree, restarted } = plan;
  // A notebook that starts over somewhere else downloads all its notes again.
  const added = tree.filter((n) => !current.has(n.nb.id) || restarted.has(n.nb.id)).map((n) => n.nb.id);
  const rows = added.length > 0 ? await api.notesIn(added) : [];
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

  const covered = vault.folders()
    .filter((f) => plan.folderTicked(f) && !now.folderTicked(f))
    .sort(byDepthThenName);
  for (const folder of covered) {
    const here = files.filter((p) => dirname(p) === folder);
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
    if (canUpload) for (const p of here) if (readDoitId(await vault.read(p)) === null) up++;
  }
  return { down, up, refused };
}
