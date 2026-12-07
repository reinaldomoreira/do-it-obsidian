import { debounce, getLanguage, moment, Notice, Plugin, TFolder, type ObsidianProtocolData } from 'obsidian';
import { PostgrestApi, type RemoteNotebook } from './api';
import { authorizeUrl, discover, exchangeCode, pkcePair, register, Session, type TokenStore } from './auth';
import { errorText, NotSignedInError } from './errors';
import { languageCode, setLanguage, t } from './i18n';
import { uuidv7 } from './ids';
import { ObsidianBases } from './obsidianBases';
import { obsidianHttp } from './obsidianHttp';
import { createTokenStore, moveLegacyTokens } from './obsidianSecrets';
import { ObsidianVault } from './obsidianVault';
import { maxKey, orderKeyAfter } from './orderKey';
import { adoptUser, clampPoll, withDefaults, type PluginData } from './pluginData';
import { previewSelection, type Preview } from './preview';
import { liveChildren } from './roots';
import { RunCoalescer } from './runCoalescer';
import { recordFailure, recordSuccess } from './runResult';
import type { Selection } from './selection';
import { SessionGuard } from './sessionGuard';
import { completeSignIn, type SignInOutcome } from './signInReturn';
import { DoitSettingTab } from './settingsTab';
import { confirmHeld, forgetRetiredFile, heldCount, type SyncData } from './state';
import { rebaseFolder, runSync, type SyncDeps, type SyncReport } from './sync';

const DEBOUNCE_MS = 5_000;
// If the metadata cache's first `resolved` event was missed (it can fire before the layout is ready), start anyway:
// the engine refuses to delete anything while the cache is incomplete.
const RESOLVE_FALLBACK_MS = 10_000;

const randomBytes = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));

export default class DoitSyncPlugin extends Plugin {
  data!: PluginData;
  private session: Session | null = null;
  private api: PostgrestApi | null = null;
  private store!: TokenStore;
  private tab: DoitSettingTab | null = null;
  private readonly sessions = new SessionGuard();
  /** Layout and metadata cache are ready: before this, the vault looks incomplete and a run would read it as deletions. */
  private ready = false;
  private disposed = false;
  private readonly runs = new RunCoalescer<SyncReport>();
  private pollId: number | null = null;
  private readonly requestSync = debounce(() => void this.runNow(), DEBOUNCE_MS, true);

  async onload(): Promise<void> {
    // `getLanguage` is undefined before Obsidian 1.8.7 (minAppVersion is 1.6.6).
    setLanguage(languageCode(typeof getLanguage === 'function' ? getLanguage() : null, window.localStorage.getItem('language'), moment.locale()));
    this.data = withDefaults(((await this.loadData()) ?? {}) as Partial<PluginData>);
    if (!this.data.secretKey) {
      this.data.secretKey = Array.from(randomBytes(8), (b) => b.toString(16).padStart(2, '0')).join('');
      await this.persist();
    }
    const tokenData = {
      load: async () => this.data.tokens ?? null,
      save: async (tokens: PluginData['tokens'] | null) => {
        if (tokens) this.data.tokens = tokens;
        else delete this.data.tokens;
        await this.persist();
      },
    };
    this.store = createTokenStore(this.app, tokenData, this.data.secretKey);
    await moveLegacyTokens(this.store, tokenData);

    this.tab = new DoitSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    this.addCommand({ id: 'sync-now', name: t('cmdSyncNow'), callback: () => void this.syncNowWithNotice() });
    this.addCommand({
      id: 'confirm-held-deletes',
      name: t('cmdConfirmHeldDeletes'),
      checkCallback: (checking) => {
        if (this.heldDeleteCount() === 0) return false;
        if (!checking) void this.confirmHeldDeletes();
        return true;
      },
    });
    this.registerObsidianProtocolHandler('do-it-auth', (params) => void this.completeSignIn(params));

    this.registerEvent(this.app.vault.on('create', () => this.requestSync()));
    this.registerEvent(this.app.vault.on('modify', () => this.requestSync()));
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (forgetRetiredFile(this.data.sync, file.path)) void this.persist();
        this.requestSync();
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (file instanceof TFolder) {
          // A running sync follows the rebase through its own follower.
          rebaseFolder(this.data.selection, this.data.sync, oldPath, file.path);
          void this.persist();
        } else if (forgetRetiredFile(this.data.sync, oldPath)) void this.persist();
        this.requestSync();
      }),
    );
    this.startPolling();

    this.app.workspace.onLayoutReady(() => {
      void (async () => {
        await this.openSession();
        await this.persist();
        this.whenCacheResolved(() => {
          this.ready = true;
          void this.runNow();
        });
      })();
    });
  }

  onunload(): void {
    // The session is left alone: an in-flight refresh must still save its rotated token, or the stored one is burned.
    this.disposed = true;
    this.requestSync.cancel();
  }

  private whenCacheResolved(go: () => void): void {
    let fired = false;
    let timer = 0;
    const fire = () => {
      if (fired) return;
      fired = true;
      window.clearTimeout(timer);
      this.app.metadataCache.offref(ref);
      if (!this.disposed) go();
    };
    const ref = this.app.metadataCache.on('resolved', fire);
    timer = window.setTimeout(fire, RESOLVE_FALLBACK_MS);
    this.register(() => {
      window.clearTimeout(timer);
      this.app.metadataCache.offref(ref);
    });
  }

  // ---- state for the settings tab ----

  isSignedIn(): boolean {
    return this.session !== null;
  }

  tokenStoreSecure(): boolean {
    return this.store.secure;
  }

  vaultFolders(): string[] {
    return new ObsidianVault(this.app).folders();
  }

  /** Every API call of the settings tab goes through here, so a revoked grant is noticed wherever it is hit. */
  async withApi<T>(fn: (api: PostgrestApi) => Promise<T>): Promise<T> {
    const gen = this.sessions.current;
    try {
      if (!this.api) throw new NotSignedInError();
      return await fn(this.api);
    } catch (e) {
      await this.onApiError(e, gen);
      throw e;
    }
  }

  /** What `selection` would download and upload; `opts.pendingNotebook` stands in for a notebook not created yet. */
  preview(selection: Selection, opts?: { pendingNotebook?: RemoteNotebook }): Promise<Preview> {
    return this.withApi((api) => previewSelection(this.syncDeps(api), selection, opts));
  }

  async applySelection(next: Selection): Promise<void> {
    // Replaced, not assigned in place: a running sync reads its own copy (with its frozen tree), and mixing the two would plan a notebook twice.
    this.data.selection = next;
    await this.persist();
    void this.runNow();
  }

  heldDeleteCount(): number {
    return heldCount(this.data.sync);
  }

  /** Approves the deletes the engine held back; it sends them to the do-it Trash on this run. */
  async confirmHeldDeletes(): Promise<void> {
    confirmHeld(this.data.sync);
    await this.persist();
    void this.runNow();
  }

  async setPollMinutes(minutes: number): Promise<void> {
    this.data.pollMinutes = clampPoll(minutes);
    await this.persist();
    this.startPolling();
  }

  /** A top-level notebook as it will exist once created, so the preview can count against it before anything is written to do-it. */
  draftNotebook(name: string): Promise<RemoteNotebook> {
    return this.withApi(async (api) => {
      const tops = liveChildren(await api.listNotebooks())(null);
      const last = maxKey(tops.map((n) => n.order_key));
      return {
        id: uuidv7(Date.now(), randomBytes),
        owner_id: api.userId(),
        name,
        parent_id: null,
        is_general: false,
        order_key: orderKeyAfter(last),
        version: 1,
        updated_at: new Date().toISOString(),
        deleted_at: null,
      };
    });
  }

  createNotebook(draft: RemoteNotebook): Promise<RemoteNotebook | null> {
    return this.withApi((api) =>
      api.insertNotebook({ id: draft.id, owner_id: draft.owner_id, name: draft.name, parent_id: null, order_key: draft.order_key, created_at: draft.updated_at }),
    );
  }

  // ---- sign in / out ----

  async signIn(): Promise<void> {
    try {
      const meta = await discover(obsidianHttp, __SUPABASE_URL__);
      const clientId = this.data.clientId ?? (await register(obsidianHttp, meta));
      this.data.clientId = clientId;
      const { verifier, challenge, state } = await pkcePair();
      this.data.pendingSignIn = { state, verifier, clientId, meta };
      await this.persist();
      window.open(authorizeUrl(meta, { clientId, challenge, state }));
    } catch (e) {
      new Notice(t('noticeError', { error: errorText(e) }));
    }
  }

  private async completeSignIn(params: ObsidianProtocolData): Promise<void> {
    const outcome = await completeSignIn(this.data, params, {
      persist: () => this.persist(),
      exchange: (pending, code) => exchangeCode(obsidianHttp, pending.meta, { clientId: pending.clientId, code, verifier: pending.verifier }),
      start: async (tokens) => {
        await this.store.save(tokens);
        await this.openSession();
        this.data.sync.lastError = null;
        await this.persist();
      },
    });
    this.announceSignIn(outcome);
  }

  private announceSignIn(outcome: SignInOutcome): void {
    if (outcome.kind === 'denied') new Notice(t('noticeError', { error: t('errorSignInFailed') }));
    else if (outcome.kind === 'failed') new Notice(t('noticeError', { error: errorText(outcome.error) }));
    else if (outcome.kind === 'signedIn') {
      new Notice(t('noticeSignedIn'));
      this.refreshSettings();
      void this.runNow();
    }
  }

  async signOut(): Promise<void> {
    const session = this.session;
    this.dropSession();
    await session?.signOut();
    await this.store.clear();
    this.data.sync.lastError = null;
    await this.persist();
  }

  private dropSession(): void {
    this.session?.dispose();
    this.session = null;
    this.api = null;
    this.sessions.bump();
  }

  private async openSession(): Promise<void> {
    this.dropSession();
    this.session = await Session.load({ http: obsidianHttp, store: this.store });
    if (!this.session) return;
    this.api = new PostgrestApi(obsidianHttp, this.session, { supabaseUrl: __SUPABASE_URL__, publishableKey: __SUPABASE_PUBLISHABLE_KEY__ });
    if (adoptUser(this.data, this.session.userId())) await this.bases().clear();
  }

  /** Revocation hit by any API user: sign out once, and only if the error belongs to the session still in use. */
  private async onApiError(e: unknown, gen: number): Promise<void> {
    if (!this.sessions.revokesCurrent(e, gen)) return;
    this.dropSession();
    new Notice(t('noticeError', { error: recordFailure(this.data.sync, true, e) }));
    await this.persist();
    this.refreshSettings();
  }

  // ---- sync ----

  private startPolling(): void {
    if (this.pollId !== null) window.clearInterval(this.pollId);
    this.pollId = this.registerInterval(window.setInterval(() => void this.runNow(), this.data.pollMinutes * 60_000));
  }

  private async syncNowWithNotice(): Promise<void> {
    if (!this.session) return void new Notice(t('noticeError', { error: t('errorNotSignedIn') }));
    if (this.data.selection.pairs.length === 0) return void new Notice(t('noticeNothingSelected'));
    const report = await this.runNow();
    if (report) new Notice(t('noticeSyncDone', { pulled: report.pulled, pushed: report.pushed }));
  }

  private runNow(): Promise<SyncReport | null> {
    if (this.disposed || !this.ready) return Promise.resolve(null);
    return this.runs.request(() => this.runOnce(), () => this.api !== null && !this.disposed);
  }

  private async runOnce(): Promise<SyncReport | null> {
    // Once more after the last untick: runSync reads and writes nothing then, but forgets what the last run synced.
    if (!this.api || (this.data.selection.pairs.length === 0 && this.data.sync.syncedNotebooks.length === 0)) return null;
    const gen = this.sessions.current;
    const deps: SyncDeps = { ...this.syncDeps(this.api), notify: (n) => void new Notice(t(n.key, { command: t('cmdConfirmHeldDeletes'), ...n.params })) };
    try {
      const report = await runSync(deps);
      recordSuccess(this.data.sync, gen === this.sessions.current);
      return report;
    } catch (e) {
      await this.onApiError(e, gen);
      recordFailure(this.data.sync, gen === this.sessions.current, e);
      return null;
    } finally {
      await this.persist();
      this.refreshSettings();
    }
  }

  private syncDeps(api: PostgrestApi): Omit<SyncDeps, 'notify'> {
    return {
      api,
      vault: new ObsidianVault(this.app),
      bases: this.bases(),
      selection: this.data.selection,
      liveSelection: () => this.data.selection,
      data: this.data.sync,
      now: () => new Date(),
      random: randomBytes,
      persist: () => this.persist(),
    };
  }

  private bases(): ObsidianBases {
    return new ObsidianBases(this.app, this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`);
  }

  private persist(): Promise<void> {
    return this.saveData(this.data);
  }

  private refreshSettings(): void {
    this.tab?.refresh();
  }
}
