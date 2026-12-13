import { Notice, PluginSettingTab, requireApiVersion, Setting, type App, type SettingDefinitionRender } from 'obsidian';
import type { RemoteNotebook } from './api';
import { errorText } from './errors';
import { currentLanguage, t, tCount } from './i18n';
import { DestinationModal, FolderModal, PreviewModal } from './modals';
import type DoitSyncPlugin from './main';
import { notebookTree, type NotebookNode } from './notebookTree';
import { POLL_MAX, POLL_MIN } from './pluginData';
import type { Preview } from './preview';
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
import { planSelection, type Plan } from './tree';

interface Row {
  key: string;
  label: string;
  children: Row[];
  ticked: boolean;
  onToggle(checked: boolean): Promise<void>;
}

/** A settings row: what Obsidian's settings search indexes, and how the row is drawn on every version. */
interface Def {
  name: string;
  desc?: string;
  searchable?: boolean;
  draw: (setting: Setting) => void;
}

export class DoitSettingTab extends PluginSettingTab {
  private readonly collapsed = new Set<string>();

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
    rows.push({
      name: t('settingsPollName'),
      draw: (s) =>
        void s
          .setName(t('settingsPollName'))
          .setDesc(t('settingsPollDesc', { min: POLL_MIN, max: POLL_MAX }))
          .addText((x) =>
            x.setValue(String(data.pollMinutes)).onChange(async (v) => {
              const n = Number(v);
              if (v.trim() !== '' && Number.isFinite(n)) await this.plugin.setPollMinutes(n);
            }),
          ),
    });
    rows.push(note(data.sync.lastSync ? t('settingsLastSync', { time: new Date(data.sync.lastSync).toLocaleString(currentLanguage()) }) : t('settingsLastSyncNever')));
    if (data.sync.lastError) rows.push(note(t('settingsLastError', { error: data.sync.lastError }), true));

    const held = this.plugin.heldDeleteCount();
    if (held > 0) {
      rows.push({
        name: tCount('settingsHeldDeletes', held),
        draw: (s) =>
          void s
            .setName('')
            .setDesc(tCount('settingsHeldDeletes', held))
            .addButton((b) => b.setButtonText(t('settingsHeldDeletesConfirm')).onClick(() => void this.plugin.confirmHeldDeletes().then(() => this.redraw()))),
      });
    }

    // Both trees draw from one plan, which needs do-it's notebooks: what a folder syncs depends on where they go.
    // Fetched on the first draw only: Obsidian also asks for the definitions at startup, to index them for search.
    let loading: Promise<{ plan: Plan; all: RemoteNotebook[]; k: Known }> | undefined;
    const load = () =>
      (loading ??= this.plugin.withApi((api) => api.listNotebooks()).then((all) => ({ plan: planSelection(this.selection, all, data.sync), all, k: this.known(all) })));
    const tree = (heading: string, desc: string, build: (loaded: { plan: Plan; all: RemoteNotebook[]; k: Known }) => Row[], emptyText: string): Def[] => [
      { name: heading, desc, draw: (s) => void s.setName(heading).setDesc(desc).setHeading() },
      {
        name: heading,
        searchable: false,
        draw: (s) => {
          const el = s.settingEl;
          el.addClass('do-it-block');
          const say = (text: string) => {
            el.empty();
            el.createDiv({ cls: 'setting-item-description', text });
          };
          if (!signedIn) return say(t('settingsNotebooksSignedOut'));
          say(t('settingsNotebooksLoading'));
          load()
            .then((loaded) => {
              const nodes = build(loaded);
              if (nodes.length === 0 && emptyText) return say(emptyText);
              el.empty();
              el.toggle(nodes.length > 0);
              this.renderTree(el, nodes);
            })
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
    this.containerEl.empty();
    for (const def of this.defs()) def.draw(new Setting(this.containerEl));
  }

  private redraw(): void {
    if (requireApiVersion('1.13.0')) this.update();
    else this.draw();
  }

  /** Redraws for a finished run, unless that would steal focus from a text field or the tab is not on screen. */
  refresh(): void {
    const el = this.containerEl;
    if (!el.isShown()) return;
    const active = el.ownerDocument.activeElement;
    if (active?.instanceOf(HTMLInputElement) && active.type === 'text' && el.contains(active)) return;
    this.redraw();
  }

  private get selection(): Selection {
    return this.plugin.data.selection;
  }

  private known(notebooks: RemoteNotebook[]): Known {
    return { notebooks, data: this.plugin.data.sync };
  }

  private folderTree(plan: Plan, k: Known): Row[] {
    const paths = this.plugin.vaultFolders();
    const build = (parent: string | null): Row[] =>
      paths
        .filter((p) => (p.includes('/') ? dirname(p) : null) === parent)
        .sort((a, b) => a.localeCompare(b))
        .map((p) => ({
          key: `f:${p}`,
          label: basename(p),
          children: build(p),
          ticked: plan.folderTicked(p),
          onToggle: (checked) => this.toggleFolder(p, checked, k),
        }));
    return build(null);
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

  private renderTree(el: HTMLElement, nodes: Row[]): void {
    if (nodes.length === 0) return;
    const ul = el.createEl('ul', { cls: 'do-it-tree' });
    for (const node of nodes) {
      const li = ul.createEl('li');
      const row = li.createDiv({ cls: 'do-it-tree-row' });
      const open = !this.collapsed.has(node.key);
      // Every row keeps the toggle's slot, so a leaf's checkbox lines up with its siblings'.
      if (node.children.length === 0) row.createSpan({ cls: 'do-it-tree-toggle' });
      else {
        const toggle = row.createEl('button', {
          cls: 'do-it-tree-toggle',
          text: open ? '▾' : '▸',
          attr: { 'aria-expanded': String(open), 'aria-label': t(open ? 'settingsCollapse' : 'settingsExpand', { name: node.label }) },
        });
        toggle.addEventListener('click', () => {
          if (open) this.collapsed.add(node.key);
          else this.collapsed.delete(node.key);
          this.redraw();
        });
      }
      const label = row.createEl('label', { cls: 'do-it-tree-label' });
      const box = label.createEl('input', { type: 'checkbox' });
      box.checked = node.ticked;
      label.createSpan({ text: node.label });
      box.addEventListener('change', () => {
        box.disabled = true;
        void node
          .onToggle(box.checked)
          .catch((e: unknown) => new Notice(t('noticeError', { error: errorText(e) })))
          .finally(() => this.redraw());
      });
      if (open && node.children.length > 0) this.renderTree(li, node.children);
    }
  }

  private async toggleFolder(folder: string, checked: boolean, drawn: Known): Promise<void> {
    if (!checked) return this.plugin.applySelection(untickFolder(this.selection, folder, drawn.notebooks));
    if (!this.plugin.isSignedIn()) return void new Notice(t('noticeError', { error: t('errorNotSignedIn') }));
    const k = this.known(await this.plugin.withApi((api) => api.listNotebooks()));
    // Only hidden under a ticked parent: that parent's pair covers it again, so there is no destination to choose.
    const back = retickFolder(this.selection, folder, k);
    if (back) return this.confirmAndApply(back);
    const choices = folderChoices(this.selection, folder, k);
    if (!choices.top && !choices.newNotebook && choices.notebooks.size === 0) return void new Notice(t('noticeFolderUnavailable', { folder }));
    const dest = await new DestinationModal(this.app, folder, k.notebooks, choices).ask();
    if (!dest) return;
    if (dest.kind === 'new') {
      const next = await this.confirmNewNotebook(folder, dest.name);
      if (next) await this.plugin.applySelection(next);
      return;
    }
    const next = tickFolder(this.selection, folder, dest.kind === 'top' ? null : dest.id);
    await this.confirmAndApply(next);
  }

  /** The notebook is created only after Confirm, so cancelling leaves nothing behind in do-it. */
  private async confirmNewNotebook(folder: string, name: string): Promise<Selection | null> {
    const draft = await this.plugin.draftNotebook(name);
    const next = tickFolder(this.selection, folder, draft.id);
    const preview = await this.preview(next, draft);
    if (!preview || !(await new PreviewModal(this.app, preview).ask())) return null;
    if (!(await this.plugin.createNotebook(draft))) {
      new Notice(t('noticeNewNotebookFailed', { name }));
      return null;
    }
    return next;
  }

  private async toggleNotebook(nb: RemoteNotebook, checked: boolean, k: Known): Promise<void> {
    if (!checked) return this.plugin.applySelection(untickNotebook(this.selection, nb.id, k.notebooks));
    const back = retickNotebook(this.selection, nb.id, k);
    if (back) return this.confirmAndApply(back);
    const pairable = folderPairer(this.selection, nb.id, k);
    const picked = await new FolderModal(this.app, nb.name, this.plugin.vaultFolders().filter(pairable), pairable).ask();
    if (!picked) return;
    await this.confirmAndApply(tickNotebook(this.selection, nb.id, picked.folder));
  }

  private async confirmAndApply(next: Selection): Promise<void> {
    const preview = await this.preview(next);
    if (preview && (await new PreviewModal(this.app, preview).ask())) await this.plugin.applySelection(next);
  }

  private async preview(next: Selection, pendingNotebook?: RemoteNotebook): Promise<Preview | null> {
    try {
      return await this.plugin.preview(next, { pendingNotebook });
    } catch (e) {
      new Notice(t('noticePreviewFailed', { error: errorText(e) }));
      return null;
    }
  }
}
