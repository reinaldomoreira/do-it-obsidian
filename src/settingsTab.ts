import { Notice, PluginSettingTab, requireApiVersion, Setting, type App, type SettingDefinitionRender } from 'obsidian';
import type { RemoteNotebook } from './api';
import { errorText } from './errors';
import { currentLanguage, t, tCount } from './i18n';
import { DestinationModal, FolderModal, PreviewModal, RemovePairModal } from './modals';
import type DoitSyncPlugin from './main';
import { notebookTree, type NotebookNode } from './notebookTree';
import { POLL_MAX, POLL_MIN } from './pluginData';
import type { Preview } from './preview';
import { unavailableNotebook } from './removePair';
import {
  folderChoices,
  folderPairer,
  retickFolder,
  retickNotebook,
  tickFolder,
  tickNotebook,
  untickFolder,
  untickNotebook,
  type Known,
  type Selection,
} from './selection';
import { basename, dirname } from './paths';
import { isKeptMove } from './state';
import { planSelection, type Plan } from './tree';

interface Row {
  key: string;
  label: string;
  children: Row[];
  ticked: boolean;
  onToggle(checked: boolean): Promise<void>;
}

/** Names a tree row's checkbox or arrow, or a confirm button, across redraws, so the focus finds it again. */
const FOCUS_KEY = 'data-do-it-key';

/** A settings row: what Obsidian's settings search indexes, and how the row is drawn on every version. */
interface Def {
  name: string;
  desc?: string;
  searchable?: boolean;
  draw: (setting: Setting) => void;
}

/** The line naming the folders the vault refused to move at the last run, or null when none is stuck. */
export const stuckFoldersLine = (folders: string[] | undefined): string | null =>
  folders && folders.length > 0 ? t('settingsStuckFolders', { folders: folders.join(', ') }) : null;

export class DoitSettingTab extends PluginSettingTab {
  private readonly collapsed = new Set<string>();
  /** The heading of the tree whose change is being made: one at a time, since each is planned from the selection it started with. */
  private changing: string | null = null;
  /** The last notebooks loaded, and the account they belong to: a redraw shows them until the new ones are here. */
  private shown: { userId: string | undefined; all: RemoteNotebook[] } | null = null;
  /** The checkboxes, arrows and confirm buttons on screen, by FOCUS_KEY. */
  private readonly focusable = new Map<string, HTMLElement>();
  /** The trees on screen, by heading. */
  private readonly trees = new Map<string, { box: HTMLFieldSetElement; say: (text: string) => void }>();

  constructor(app: App, private readonly plugin: DoitSyncPlugin) {
    super(app, plugin);
  }

  // One list feeds both: Obsidian 1.13+ renders it itself (and indexes the names for settings search), older versions through display().
  private defs(): Def[] {
    const data = this.plugin.data;
    const signedIn = this.plugin.isSignedIn();
    const note = (text: string, warning = false): Def => ({
      name: text,
      // Status text, not a setting to look up.
      searchable: false,
      draw: (s) => {
        s.settingEl.addClass('do-it-block');
        s.setName('').setDesc(text);
        if (warning) s.descEl.addClass('mod-warning');
      },
    });
    const rows: Def[] = [
      {
        name: t('settingsAccountName'),
        draw: (s) =>
          void s
            .setName(t('settingsAccountName'))
            .setDesc(signedIn ? t('settingsAccountSignedIn') : t('settingsAccountSignedOut'))
            .addButton((b) =>
              b
                .setButtonText(signedIn ? t('settingsSignOut') : t('settingsSignIn'))
                .setCta()
                .onClick(async () => {
                  if (this.plugin.isSignedIn()) await this.plugin.signOut();
                  else await this.plugin.signIn();
                  this.redraw();
                }),
            ),
      },
    ];
    if (signedIn && !this.plugin.tokenStoreSecure()) rows.push(note(t('settingsInsecureWarning'), true));
    if (this.plugin.isOtherAccount()) {
      rows.push({
        name: t('settingsOtherAccount'),
        searchable: false,
        draw: (s) => {
          s.settingEl.addClass('do-it-block');
          s.setName('').setDesc(t('settingsOtherAccount'));
          s.descEl.addClass('mod-warning');
          s.addButton((b) => b.setButtonText(t('settingsOtherAccountReset')).setWarning().onClick(() => void this.plugin.useThisAccount().then(() => this.redraw())));
        },
      });
    }
    rows.push({
      name: t('settingsPollName'),
      draw: (s) =>
        void s
          .setName(t('settingsPollName'))
          .setDesc(t('settingsPollDesc', { min: POLL_MIN, max: POLL_MAX }))
          .addText((x) =>
            x
              .setValue(String(data.pollMinutes))
              .onChange(async (v) => {
                const n = Number(v);
                if (v.trim() !== '' && Number.isFinite(n)) await this.plugin.setPollMinutes(n);
              })
              .inputEl.setAttribute('aria-label', t('settingsPollName')),
          ),
    });
    rows.push(note(data.sync.lastSync ? t('settingsLastSync', { time: new Date(data.sync.lastSync).toLocaleString(currentLanguage()) }) : t('settingsLastSyncNever')));
    if (data.sync.lastError) rows.push(note(t('settingsLastError', { error: data.sync.lastError }), true));
    // With nothing synced, no run updates these any more.
    const synced = data.selection.pairs.length > 0;
    const stuck = stuckFoldersLine(data.sync.failedMoves);
    if (synced && stuck !== null) rows.push(note(stuck, true));
    if (synced && data.sync.failedFolders?.length) rows.push(note(t('settingsRefusedFolders', { folders: data.sync.failedFolders.join(', ') }), true));

    const files = data.sync.failedFiles ?? [];
    const some = (paths: string[]) => paths.slice(0, 5).join(', ') + (paths.length > 5 ? ` (+${paths.length - 5})` : '');
    if (synced && files.length > 0) rows.push(note(t('settingsFailedFiles', { files: some(files) }), true));

    const held = this.plugin.heldDeleteCount();
    if (held > 0) {
      rows.push({
        name: tCount('settingsHeldDeletes', held),
        draw: (s) =>
          this.confirmButton(s.setName('').setDesc(tCount('settingsHeldDeletes', held)), 'confirm-deletes', t('settingsHeldDeletesConfirm'), () => this.plugin.confirmHeldDeletes()),
      });
    }

    const kept = Object.entries(data.sync.keptFiles ?? {});
    for (const [id, { folder, name, guess }] of synced ? Object.entries(data.sync.notebooks) : []) {
      const paths = kept.flatMap(([p, nb]) => (nb === id ? [p] : []));
      if (paths.length === 0 || !guess) continue; // confirmed: the files stay listed until the next run ends
      const text = ([['settingsKeptFiles', false], ['settingsKeptMoves', true]] as const).flatMap(([key, isMove]) => {
        const of = paths.filter((p) => isKeptMove(data.sync, p, id) === isMove);
        return of.length > 0 ? [t(key, { files: some(of), folder, notebook: name })] : [];
      }).join(' ');
      rows.push({
        name: text,
        draw: (s) =>
          this.confirmButton(s.setName('').setDesc(text), `confirm-folder ${id}`, t('settingsKeptFilesConfirm'), () => this.plugin.confirmFolder(id, folder)),
      });
    }

    // Both trees draw from one plan, which needs do-it's notebooks: what a folder syncs depends on where they go.
    // Fetched on the first draw only: Obsidian also asks for the definitions at startup, to index them for search.
    let loading: Promise<RemoteNotebook[]> | undefined;
    const { userId } = data; // the account asked, even if another one is in use when the answer comes
    const load = () =>
      (loading ??= this.plugin.withApi((api) => api.listNotebooks()).then((all) => {
        this.shown = { userId, all };
        return all;
      }));
    const tree = (heading: string, desc: string, build: (loaded: { plan: Plan; all: RemoteNotebook[]; k: Known }) => Row[], emptyText: string): Def[] => [
      { name: heading, desc, draw: (s) => void s.setName(heading).setDesc(desc).setHeading() },
      {
        name: desc, // only a key: Obsidian matches rows by name, and the heading has the other one
        searchable: false,
        draw: (s) => {
          const el = s.settingEl;
          el.addClass('do-it-block');
          el.empty();
          const status = el.createDiv({ cls: 'setting-item-description', attr: { role: 'status' } });
          const box = el.createEl('fieldset', { cls: 'do-it-tree-box', attr: { 'aria-label': heading } });
          box.disabled = this.changing !== null;
          const say = (text: string) => {
            status.setText(text);
            el.toggle(text !== '' || box.childElementCount > 0);
          };
          this.trees.set(heading, { box, say });
          if (!signedIn) return say(t('settingsNotebooksSignedOut'));
          // The choices are the other account's: ticking here would change them, for every device of the vault.
          if (this.plugin.isOtherAccount()) return say(t('settingsTreesOtherAccount'));
          const show = (all: RemoteNotebook[]) => {
            const nodes = build({ plan: planSelection(this.selection, all, data.sync), all, k: this.known(all) });
            this.keepFocus(() => {
              box.empty();
              this.renderTree(box, nodes, heading);
            });
            say(this.changing === heading ? t('settingsPreparing') : nodes.length === 0 ? emptyText : '');
          };
          const before = this.shown?.userId === userId ? this.shown!.all : null;
          if (before) show(before);
          else say(t('settingsNotebooksLoading'));
          load()
            .then((all) => { if (!before || JSON.stringify(all) !== JSON.stringify(before)) show(all); })
            .catch((e: unknown) => say(t('settingsNotebooksError', { error: errorText(e) })));
        },
      },
    ];
    rows.push(...tree(t('settingsFoldersHeading'), t('settingsFoldersDesc'), ({ plan, k }) => this.folderTree(plan, k), t('settingsNoFolders')));
    rows.push(...tree(t('settingsNotebooksHeading'), t('settingsNotebooksDesc'), ({ plan, all, k }) => this.notebookNodes(notebookTree(all), plan, k), ''));
    return rows;
  }

  getSettingDefinitions(): SettingDefinitionRender[] {
    return this.defs().map(({ draw, ...def }) => ({ ...def, render: draw }));
  }

  /** Obsidian older than 1.13 has no declarative settings and calls this instead. */
  display(): void {
    this.draw();
  }

  private draw(): void {
    const { scrollTop } = this.containerEl;
    this.containerEl.empty();
    for (const def of this.defs()) def.draw(new Setting(this.containerEl));
    this.containerEl.scrollTop = scrollTop;
  }

  /** [fallback]: the row to focus when nothing has the focus (a disabled checkbox lost it). */
  private redraw(fallback?: string): void {
    this.keepFocus(() => {
      this.focusable.clear();
      if (requireApiVersion('1.13.0')) this.update();
      else this.draw();
    }, fallback);
  }

  /** The button of a question to the user, whose row goes once it is answered. */
  private confirmButton(s: Setting, key: string, label: string, confirm: () => Promise<void>): void {
    s.addButton((b) => {
      b.setButtonText(label).onClick(() => void confirm().then(() => this.redraw()));
      b.buttonEl.setAttribute(FOCUS_KEY, key);
      this.focusable.set(key, b.buttonEl);
    });
  }

  /** Runs [draw], which replaces rows, and puts the focus back on the row that had it, or on the first one when that row is gone. */
  private keepFocus(draw: () => void, fallback?: string): void {
    const doc = this.containerEl.ownerDocument;
    const active = doc.activeElement;
    const key = active && this.containerEl.contains(active) ? active.getAttribute(FOCUS_KEY) : active === doc.body ? fallback : null;
    draw();
    if (key) (this.focusable.get(key) ?? [...this.focusable.values()][0])?.focus({ preventScroll: true });
  }

  /** Redraws for a finished run, unless that would steal focus from a text field. */
  refresh(): void {
    const el = this.containerEl;
    if (!el.isShown()) {
      // Obsidian 1.13+ opens the tab from the definitions it stored last, at startup before the session is restored.
      if (requireApiVersion('1.13.0')) this.update();
      return;
    }
    if (this.typing()) return;
    this.redraw();
  }

  /** Whether the user is in a text field of this tab (the poll interval). */
  typing(): boolean {
    const active = this.containerEl.ownerDocument.activeElement;
    return active !== null && active.instanceOf(HTMLInputElement) && active.type === 'text' && this.containerEl.contains(active);
  }

  private get selection(): Selection {
    return this.plugin.data.selection;
  }

  private known(notebooks: RemoteNotebook[]): Known {
    return { notebooks, data: this.plugin.data.sync };
  }

  private folderTree(plan: Plan, k: Known): Row[] {
    const inside = new Map<string, string[]>();
    for (const p of this.plugin.vaultFolders()) {
      const siblings = inside.get(dirname(p));
      if (siblings) siblings.push(p); else inside.set(dirname(p), [p]);
    }
    const build = (parent: string): Row[] =>
      (inside.get(parent) ?? [])
        .sort((a, b) => a.localeCompare(b))
        .map((p) => ({
          key: `f:${p}`,
          label: basename(p),
          children: build(p),
          ticked: plan.folderTicked(p),
          onToggle: (checked) => this.toggleFolder(p, checked, k),
        }));
    return build('');
  }

  private notebookNodes(nodes: NotebookNode[], plan: Plan, k: Known): Row[] {
    return nodes.map(({ nb, children }) => ({
      key: `n:${nb.id}`,
      label: nb.name,
      children: this.notebookNodes(children, plan, k),
      ticked: plan.notebookTicked(nb.id),
      onToggle: (checked) => this.toggleNotebook(nb, checked, k),
    }));
  }

  /** Runs one change with both trees disabled; whatever its end (applied, cancelled, failed), the redraw enables them again. */
  private async change(heading: string, row: Row, checked: boolean): Promise<void> {
    this.changing = heading;
    for (const { box } of this.trees.values()) box.disabled = true;
    this.trees.get(heading)?.say(t('settingsPreparing'));
    try {
      await row.onToggle(checked);
    } catch (e) {
      new Notice(t('noticeError', { error: errorText(e) }));
    } finally {
      this.changing = null;
      this.redraw(row.key);
    }
  }

  private renderTree(el: HTMLElement, nodes: Row[], heading: string): void {
    if (nodes.length === 0) return;
    const ul = el.createEl('ul', { cls: 'do-it-tree' });
    for (const node of nodes) {
      const li = ul.createEl('li');
      const row = li.createDiv({ cls: 'do-it-tree-row' });
      // Every row keeps the toggle's slot, so a leaf's checkbox lines up with its siblings'.
      if (node.children.length === 0) row.createSpan({ cls: 'do-it-tree-toggle' });
      else {
        const key = `${node.key}:arrow`;
        const toggle = row.createEl('button', { cls: 'do-it-tree-toggle', attr: { [FOCUS_KEY]: key } });
        this.focusable.set(key, toggle);
        const below = li.createDiv();
        this.renderTree(below, node.children, heading);
        // In place: a redraw would lose the focus and ask do-it for the notebooks again.
        const apply = () => {
          const open = !this.collapsed.has(node.key);
          toggle.setText(open ? '▾' : '▸');
          toggle.setAttribute('aria-expanded', String(open));
          toggle.setAttribute('aria-label', t(open ? 'settingsCollapse' : 'settingsExpand', { name: node.label }));
          below.toggle(open);
        };
        apply();
        toggle.addEventListener('click', () => {
          if (!this.collapsed.delete(node.key)) this.collapsed.add(node.key);
          apply();
        });
      }
      const label = row.createEl('label', { cls: 'do-it-tree-label' });
      const box = label.createEl('input', { type: 'checkbox', attr: { [FOCUS_KEY]: node.key } });
      this.focusable.set(node.key, box);
      box.checked = node.ticked;
      label.createSpan({ text: node.label });
      box.addEventListener('change', () => void this.change(heading, node, box.checked));
    }
  }

  private async toggleFolder(folder: string, checked: boolean, drawn: Known): Promise<void> {
    if (!checked) return this.plugin.applySelection(untickFolder(this.selection, folder, drawn.notebooks));
    if (!this.plugin.isSignedIn()) return void new Notice(t('noticeError', { error: t('errorNotSignedIn') }));
    const k = this.known(await this.plugin.withApi((api) => api.listNotebooks()));
    const dead = unavailableNotebook(this.selection, folder, k);
    if (dead !== null) {
      if (!(await new RemovePairModal(this.app, folder).ask())) return;
      // A file of that notebook in a folder that still syncs goes up once its note is forgotten.
      const preview = await this.tryPreview(() => this.plugin.previewRemoval(dead, k.notebooks));
      if (!preview || (preview.up + preview.down > 0 && !(await new PreviewModal(this.app, preview).ask()))) return;
      return this.plugin.removePair(dead, k.notebooks);
    }
    // Only hidden under a ticked parent: that parent's pair covers it again, so there is no destination to choose.
    const retick = (sel: Selection) => retickFolder(sel, folder, k);
    if (retick(this.selection)) return this.confirmAndApply(retick);
    const choices = folderChoices(this.selection, folder, k);
    if (!choices.top && !choices.newNotebook && choices.notebooks.size === 0) return void new Notice(t('noticeFolderUnavailable', { folder }));
    const dest = await new DestinationModal(this.app, folder, k.notebooks, choices).ask();
    if (!dest) return;
    if (dest.kind === 'new') return this.tickIntoNewNotebook(folder, dest.name);
    await this.confirmAndApply((sel) => tickFolder(sel, folder, dest.kind === 'top' ? null : dest.id, k.notebooks));
  }

  /** The notebook is created only after Confirm, so cancelling leaves nothing behind in do-it. */
  private async tickIntoNewNotebook(folder: string, name: string): Promise<void> {
    const draft = await this.plugin.draftNotebook(name);
    const tick = (sel: Selection) => tickFolder(sel, folder, draft.id);
    if (!(await this.confirmed(tick, draft))) return;
    const created = await this.plugin.createNotebook(draft);
    if (!created) return void new Notice(t('noticeNewNotebookFailed', { name }));
    this.shown?.all.push(created); // or its folder would show unticked until the list is loaded again
    await this.plugin.applySelection(tick(this.selection));
  }

  private async toggleNotebook(nb: RemoteNotebook, checked: boolean, k: Known): Promise<void> {
    if (!checked) return this.plugin.applySelection(untickNotebook(this.selection, nb.id, k.notebooks));
    const retick = (sel: Selection) => retickNotebook(sel, nb.id, k);
    if (retick(this.selection)) return this.confirmAndApply(retick);
    const pairable = folderPairer(this.selection, nb.id, k);
    const folders = this.plugin.vaultFolders();
    const picked = await new FolderModal(this.app, nb.name, folders.filter(pairable), new Set(folders), pairable).ask();
    if (!picked) return;
    await this.confirmAndApply((sel) => tickNotebook(sel, nb.id, picked.folder, k.notebooks));
  }

  private async confirmAndApply(change: (sel: Selection) => Selection | null): Promise<void> {
    const next = await this.confirmed(change);
    if (next) await this.plugin.applySelection(next);
  }

  /**
   * The selection with [change] made, once the user confirmed its preview. When another device's selection arrived meanwhile,
   * the change is made on that one and its preview asked again, so neither device's choice is lost.
   */
  private async confirmed(change: (sel: Selection) => Selection | null, pendingNotebook?: RemoteNotebook): Promise<Selection | null> {
    for (;;) {
      const from = this.selection;
      const next = change(from);
      if (!next) {
        new Notice(t('noticeSelectionChanged'));
        return null;
      }
      const preview = await this.tryPreview(() => this.plugin.preview(next, { pendingNotebook }));
      if (!preview || !(await new PreviewModal(this.app, preview).ask())) return null;
      if (this.plugin.isOtherAccount()) {
        new Notice(t('noticeOtherAccount'));
        return null;
      }
      if (this.selection === from) return next;
    }
  }

  private async tryPreview(load: () => Promise<Preview>): Promise<Preview | null> {
    try {
      return await load();
    } catch (e) {
      new Notice(t('noticePreviewFailed', { error: errorText(e) }));
      return null;
    }
  }
}
