import { Modal, normalizePath, Setting, type App, type TextComponent } from 'obsidian';
import type { RemoteNotebook } from './api';
import { creatableFolder, sanitizeFileName } from './fileNames';
import { t, tCount } from './i18n';
import { NOTEBOOK_MAX_DEPTH } from './limits';
import { notebookTree, type NotebookNode } from './notebookTree';
import { basename } from './paths';
import type { Preview } from './preview';

/** A modal that resolves with its result, or null when closed without choosing. */
abstract class AskModal<R> extends Modal {
  private result: R | null = null;
  private resolve!: (r: R | null) => void;

  ask(): Promise<R | null> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  protected finish(r: R): void {
    this.result = r;
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolve(this.result);
  }

  /**
   * What the dialog's text field needs once the rest is drawn. [confirm] answers why its text cannot be taken, or null when it
   * finished the dialog. Enter confirms too: nothing changes before the preview is confirmed.
   */
  protected confirmField(field: TextComponent, confirm: () => string | null): void {
    // A screen reader reads the line when it changes.
    const problem = this.contentEl.createEl('p', { cls: 'mod-warning', attr: { role: 'alert' } });
    const say = (text: string) => {
      problem.setText(text);
      field.inputEl.setAttribute('aria-invalid', String(text !== ''));
    };
    const onOk = () => {
      const why = confirm();
      if (why === null) return;
      say(why);
      field.inputEl.focus();
    };
    this.contentEl.addEventListener('input', () => say('')); // the field corrected, or another choice made in the drop-down
    field.inputEl.addEventListener('keydown', (e) => {
      // Not the Enter that picks a word in an input method, nor a held one.
      if (e.key !== 'Enter' || e.isComposing || e.repeat) return;
      e.preventDefault();
      onOk();
    });
    this.buttons(t('modalContinue'), onOk);
  }

  protected buttons(label: string, onOk: () => void): void {
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t('modalCancel')).onClick(() => this.close()))
      .addButton((b) => b.setButtonText(label).setCta().onClick(onOk));
  }
}

type Destination = { kind: 'top' } | { kind: 'existing'; id: string } | { kind: 'new'; name: string };

/** Live notebooks as `[id, label]`, depth-first, label indented by depth; only the ids in [offer] when given. */
function notebookOptions(notebooks: RemoteNotebook[], offer?: Set<string>): [string, string][] {
  const out: [string, string][] = [];
  const walk = (nodes: NotebookNode[], depth: number): void => {
    for (const { nb, children } of nodes) {
      if (!offer || offer.has(nb.id)) out.push([nb.id, `${'  '.repeat(depth)}${nb.name}`]);
      walk(children, depth + 1);
    }
  };
  walk(notebookTree(notebooks), 0);
  return out;
}

export class DestinationModal extends AskModal<Destination> {
  constructor(
    app: App,
    private readonly folder: string,
    private readonly notebooks: RemoteNotebook[],
    private readonly choices: { top: boolean; newNotebook: boolean; notebooks: Set<string> },
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText(t('modalDestTitle'));
    contentEl.createEl('p', { text: t('modalDestDesc', { folder: this.folder }) });
    const options = notebookOptions(this.notebooks, this.choices.notebooks);
    const { top, newNotebook } = this.choices;
    let choice = options[0]?.[0] ?? (top ? '__top__' : '__new__');
    let name = basename(this.folder);
    let field!: TextComponent;
    const nameSetting = new Setting(contentEl)
      .setName(t('modalDestNewName'))
      .addText((x) => (field = x.setValue(name).onChange((v) => (name = v))));
    field.inputEl.setAttribute('aria-label', t('modalDestNewName'));
    nameSetting.settingEl.toggle(choice === '__new__');
    new Setting(contentEl).setName(t('modalDestLabel')).addDropdown((d) => {
      d.selectEl.setAttribute('aria-label', t('modalDestLabel'));
      if (top) d.addOption('__top__', t('modalDestTop'));
      if (newNotebook) d.addOption('__new__', t('modalDestNew'));
      for (const [id, label] of options) d.addOption(id, label);
      d.setValue(choice).onChange((v) => {
        choice = v;
        nameSetting.settingEl.toggle(v === '__new__');
      });
    });
    this.contentEl.appendChild(nameSetting.settingEl);
    this.confirmField(field, () => {
      if (choice === '__new__' && !name.trim()) return t('modalDestNameEmpty');
      this.finish(choice === '__top__' ? { kind: 'top' } : choice === '__new__' ? { kind: 'new', name: name.trim() } : { kind: 'existing', id: choice });
      return null;
    });
  }
}

export class FolderModal extends AskModal<{ folder: string }> {
  /** [folders]: the ones offered; [existing]: every folder of the vault; [pairable]: whether a typed path may take the notebook. */
  constructor(
    app: App,
    private readonly notebook: string,
    private readonly folders: string[],
    private readonly existing: ReadonlySet<string>,
    private readonly pairable: (folder: string) => boolean,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.titleEl.setText(t('modalFolderTitle'));
    contentEl.createEl('p', { text: t('modalFolderDesc', { notebook: this.notebook }) });
    const NEW = '__new__';
    let choice = NEW;
    let path = sanitizeFileName(this.notebook);
    let field!: TextComponent;
    const pathSetting = new Setting(contentEl)
      .setName(t('modalFolderNewPath'))
      .addText((x) => (field = x.setPlaceholder(t('modalFolderNewPlaceholder')).setValue(path).onChange((v) => (path = v))));
    field.inputEl.setAttribute('aria-label', t('modalFolderNewPath'));
    new Setting(contentEl).setName(t('modalFolderLabel')).addDropdown((d) => {
      d.selectEl.setAttribute('aria-label', t('modalFolderLabel'));
      d.addOption(NEW, t('modalFolderNew'));
      for (const f of [...this.folders].sort()) d.addOption(f, f);
      d.setValue(choice).onChange((v) => {
        choice = v;
        pathSetting.settingEl.toggle(v === NEW);
      });
    });
    contentEl.appendChild(pathSetting.settingEl);
    this.confirmField(field, () => {
      // The form the vault keeps (no-break spaces, NFC), so the pair matches the folder Obsidian creates.
      const folder = choice === NEW ? normalizePath(path.trim()).replace(/^\/$/, '') : choice;
      if (!folder) return t('modalFolderEmpty');
      if (!creatableFolder(folder, (p) => this.existing.has(p))) return t('modalFolderBadName');
      // A typed path can name a folder the dropdown leaves out.
      if (!this.pairable(folder)) return t('modalFolderTaken');
      this.finish({ folder });
      return null;
    });
  }
}

export class RemovePairModal extends AskModal<true> {
  constructor(app: App, private readonly folder: string) {
    super(app);
  }

  onOpen(): void {
    this.titleEl.setText(t('modalRemovePairTitle'));
    this.contentEl.createEl('p', { text: t('modalRemovePairWhy', { folder: this.folder }) });
    this.contentEl.createEl('p', { text: t('modalRemovePairEffect') });
    this.contentEl.createEl('p', { text: t('modalRemovePairNext') });
    this.buttons(t('modalRemovePairConfirm'), () => this.finish(true));
  }
}

export class PreviewModal extends AskModal<true> {
  constructor(app: App, private readonly preview: Preview) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    const { down, up, refused } = this.preview;
    this.titleEl.setText(t('modalPreviewTitle'));
    contentEl.createEl('p', { text: [tCount('modalPreviewDown', down), tCount('modalPreviewUp', up)].join(' ') });
    if (refused.length > 0) {
      contentEl.createEl('p', { text: t('modalPreviewRefused') });
      const list = contentEl.createEl('ul');
      for (const r of refused) {
        const key = r.reason === 'depth' ? 'modalPreviewRefusedDepth' : r.reason === 'shared' ? 'modalPreviewRefusedShared' : 'modalPreviewRefusedLoose';
        list.createEl('li', { text: t(key, { path: r.path, max: NOTEBOOK_MAX_DEPTH }) });
      }
    }
    this.buttons(t('modalConfirm'), () => this.finish(true));
  }
}
