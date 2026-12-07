import { Notice, PluginSettingTab, Setting, type App } from 'obsidian';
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

export class DoitSettingTab extends PluginSettingTab {
  private readonly collapsed = new Set<string>();

  constructor(app: App, private readonly plugin: DoitSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const data = this.plugin.data;

    const signedIn = this.plugin.isSignedIn();
    new Setting(containerEl)
      .setName(t('settingsAccountName'))
      .setDesc(signedIn ? t('settingsAccountSignedIn') : t('settingsAccountSignedOut'))
      .addButton((b) =>
        b
          .setButtonText(signedIn ? t('settingsSignOut') : t('settingsSignIn'))
          .setCta()
          .onClick(async () => {
            if (signedIn) await this.plugin.signOut();
            else await this.plugin.signIn();
            this.display();
          }),
      );
    if (signedIn && !this.plugin.tokenStoreSecure()) {
      this.note(containerEl, t('settingsInsecureWarning'), true);
    }

    new Setting(containerEl)
      .setName(t('settingsPollName'))
      .setDesc(t('settingsPollDesc', { min: POLL_MIN, max: POLL_MAX }))
      .addText((x) =>
        x.setValue(String(data.pollMinutes)).onChange(async (v) => {
          const n = Number(v);
          if (v.trim() !== '' && Number.isFinite(n)) await this.plugin.setPollMinutes(n);
        }),
      );

    this.note(containerEl, data.sync.lastSync ? t('settingsLastSync', { time: new Date(data.sync.lastSync).toLocaleString(currentLanguage()) }) : t('settingsLastSyncNever'));
    if (data.sync.lastError) this.note(containerEl, t('settingsLastError', { error: data.sync.lastError }), true);

    const held = this.plugin.heldDeleteCount();
    if (held > 0) {
      new Setting(containerEl)
        .setDesc(tCount('settingsHeldDeletes', held))
        .addButton((b) => b.setButtonText(t('settingsHeldDeletesConfirm')).onClick(() => void this.plugin.confirmHeldDeletes().then(() => this.display())));
    }

    // Both trees draw from one plan, which needs do-it's notebooks: what a folder syncs depends on where they go.
    new Setting(containerEl).setName(t('settingsFoldersHeading')).setDesc(t('settingsFoldersDesc')).setHeading();
    const foldersEl = containerEl.createDiv();
    new Setting(containerEl).setName(t('settingsNotebooksHeading')).setDesc(t('settingsNotebooksDesc')).setHeading();
    const notebooksEl = containerEl.createDiv();
    const say = (text: string) => {
      for (const el of [foldersEl, notebooksEl]) {
        el.empty();
        this.note(el, text);
      }
    };
    if (!signedIn) return say(t('settingsNotebooksSignedOut'));
    say(t('settingsNotebooksLoading'));
    this.plugin
      .withApi((api) => api.listNotebooks())
      .then((all) => {
        const k = this.known(all);
        const plan = planSelection(this.selection, all, data.sync);
        foldersEl.empty();
        notebooksEl.empty();
        this.renderTree(foldersEl, this.folderTree(plan, k), t('settingsNoFolders'));
        this.renderTree(notebooksEl, this.notebookNodes(notebookTree(all), plan, k), '');
      })
      .catch((e: unknown) => say(t('settingsNotebooksError', { error: errorText(e) })));
  }

  /** Redraws for a finished run, unless that would steal focus from a text field or the tab is not on screen. */
  refresh(): void {
    const el = this.containerEl;
    if (!el.isShown()) return;
    const active = el.ownerDocument.activeElement;
    if (active instanceof HTMLInputElement && active.type === 'text' && el.contains(active)) return;
    this.display();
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

  /** A line of text laid out like a setting row, so it lines up with the settings around it on desktop and mobile. */
  private note(el: HTMLElement, text: string, warning = false): void {
    el.createDiv({ cls: 'setting-item do-it-block' }).createDiv({ cls: warning ? 'setting-item-description mod-warning' : 'setting-item-description', text });
  }

  private renderTree(el: HTMLElement, nodes: Row[], emptyText: string): void {
    if (nodes.length === 0) {
      if (emptyText) this.note(el, emptyText);
      return;
    }
    const ul = (el.matches('li') ? el : el.createDiv({ cls: 'setting-item do-it-block' })).createEl('ul', { cls: 'do-it-tree' });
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
          this.display();
        });
      }
      const label = row.createEl('label', { cls: 'do-it-tree-label' });
      const box = label.createEl('input', { type: 'checkbox' });
      box.checked = node.ticked;
      label.createSpan({ text: node.label });
      box.addEventListener('change', async () => {
        box.disabled = true;
        try {
          await node.onToggle(box.checked);
        } catch (e) {
          new Notice(t('noticeError', { error: errorText(e) }));
        } finally {
          this.display();
        }
      });
      if (open && node.children.length > 0) this.renderTree(li, node.children, '');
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
