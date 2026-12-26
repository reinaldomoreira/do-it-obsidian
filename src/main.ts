import { debounce, getLanguage, Notice, Plugin, TFile, TFolder, type ObsidianProtocolData } from 'obsidian';
import { PostgrestApi, type RemoteNotebook } from './api';
import { authorizeUrl, discover, exchangeCode, pkcePair, register, Session, type TokenStore } from './auth';
import { DeviceState, loadDeviceState, sharedData } from './deviceState';
import { errorText, NotSignedInError, SaveError } from './errors';
import { normalizeDoitId } from './frontmatter';
import { setLanguage, t } from './i18n';
import { uuidv7 } from './ids';
import { legacyBase } from './obsidianBases';
import { openDeviceDb } from './obsidianDeviceDb';
import { obsidianHttp } from './obsidianHttp';
import { createTokenStore, localStore, moveLocalTokens } from './obsidianSecrets';
import { ObsidianVault } from './obsidianVault';
import { maxKey, orderKeyAfter } from './orderKey';
import { lower } from './paths';
import { checkAccount, clampPoll, claimSecretKey, useAccount, withDefaults, type PluginData } from './pluginData';
import { previewSelection, type Preview } from './preview';
import { removePair } from './removePair';
import { liveChildren } from './roots';
import { handOver, ReadyGate, RunCoalescer, takeOver, type Handover } from './runCoalescer';
import { recordFailure, recordSuccess } from './runResult';
import type { Selection } from './selection';
import { SessionGuard } from './sessionGuard';
import { completeSignIn, type SignInOutcome } from './signInReturn';
import { DoitSettingTab } from './settingsTab';
import { confirmFolder, confirmHeld, emptySyncData, fileMoved, folderGone, forgetCopy, forgetRetiredFile, heldCount, noteIndex, renameKept, type NoteIndex, type SyncData } from './state';
import { hasFolder, rebaseFolder, RunStopped, runSync, waitLeft, type SyncDeps, type SyncReport } from './sync';

const DEBOUNCE_MS = 5_000;
/** Short: a move not saved when Obsidian is killed counts as one nobody saw. */
const SAVE_MOVES_MS = 1_000;
// Long enough for a run to reach its next step and save; a request that hangs past it no longer holds the plugin back.
const HANDOVER_MS = 30_000;
const SECRET_KEY_SLOT = 'do-it-secret-key';
// If the metadata cache's first `resolved` event was missed (it can fire before the layout is ready), start anyway:
// the engine refuses to delete anything while the cache is incomplete.
const RESOLVE_FALLBACK_MS = 10_000;

const randomBytes = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));

export default class DoitSyncPlugin extends Plugin {
  data!: PluginData;
  private session: Session | null = null;
  private api: PostgrestApi | null = null;
  private store!: TokenStore;
  private device!: DeviceState;
  /** The account this device's state belongs to. */
  private deviceUserId: string | null = null;
  /** Signed in to another account than the one the vault's selection belongs to: no run until the user starts over. */
  private otherAccount = false;
  private tab: DoitSettingTab | null = null;
  private readonly sessions = new SessionGuard();
  /** Layout and metadata cache are ready: before this, the vault looks incomplete and a run would read it as deletions. */
  private readonly gate = new ReadyGate();
  private disposed = false;
  private handover: Handover | null = null;
  private readonly runs = new RunCoalescer<SyncReport>((a, b) => ({ pulled: a.pulled + b.pulled, pushed: a.pushed + b.pushed, conflicts: a.conflicts + b.conflicts }));
  /** An earlier version's state, as data.json holds it: it stays there until this device has it. */
  private legacySync: SyncData | undefined;
  /** data.json as last read or written, or null when that failed: saving the same again could undo what another device just wrote. */
  private written: string | null = null;
  private writing: Promise<void> = Promise.resolve();
  /** The `state` of the sign-in started here, whose way back another device's data.json must not take away. */
  private signInState: string | null = null;
  /** Why the last run failed, or null; `lastError` outlives the run, so it cannot tell. */
  private runError: string | null = null;
  private pollId: number | null = null;
  private waitId: number | null = null;
  private readonly requestSync = debounce(() => void this.runNow(), DEBOUNCE_MS, true);
  /** The state is written whole, so a batch of moved files is saved once. */
  private readonly saveMoves = debounce(() => this.save(), SAVE_MOVES_MS);
  /** For the rename events since the last run or folder rename; null when the notes have to be read again. */
  private noteIndex: NoteIndex | null = null;

  async onload(): Promise<void> {
    setLanguage(getLanguage());
    // A reload or an update during a run: that run must end, and save, before this instance reads data.json, or two runs write the vault at once.
    await takeOver(this.app, HANDOVER_MS);
    if (this.disposed) return; // unloaded again while it waited
    const saved = ((await this.loadData()) ?? {}) as Partial<PluginData>;
    // A copy: a run changes the objects of [saved].
    this.legacySync = saved.sync && (JSON.parse(JSON.stringify(saved.sync)) as SyncData);
    this.data = withDefaults(saved);
    this.written = JSON.stringify(this.fileContent());
    // `appId` is not in obsidian.d.ts; the vault name is the fallback where it is absent.
    const vaultId = (this.app as unknown as { appId?: string }).appId ?? this.app.vault.getName();
    this.device = new DeviceState(await openDeviceDb(vaultId));
    const record = await loadDeviceState(this.device, saved, legacyBase(this.app, this.pluginDir()));
    this.data.sync = record.sync;
    this.deviceUserId = record.userId;
    const newKey = () => Array.from(randomBytes(8), (b) => b.toString(16).padStart(2, '0')).join('');
    const local = localStore(this.app);
    const claim = claimSecretKey(this.data, vaultId, local.load(SECRET_KEY_SLOT), newKey);
    this.store = createTokenStore(this.app, local, claim.key);
    // Into the store before the key is kept and data.json drops them: a load cut short in between adopts them again.
    if (claim.tokens && !(await this.store.load())) await this.store.save(claim.tokens);
    local.save(SECRET_KEY_SLOT, claim.key);
    // Also when data.json still holds an earlier version's state: it is on this device now, and data.json drops it.
    if (claim.changed || saved.sync !== undefined) await this.save();
    await moveLocalTokens(this.store, local);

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
        const known = forgetCopy(this.data.sync, file.path);
        const lost = file instanceof TFolder && folderGone(this.data.sync, file.path);
        if (forgetRetiredFile(this.data.sync, file.path) || known || lost) void this.save();
        this.requestSync();
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (file instanceof TFolder) {
          // A running sync follows the rebase through its own follower.
          const vault = new ObsidianVault(this.app);
          rebaseFolder(this.data.selection, this.data.sync, oldPath, file.path, (p) => vault.exists(p), (p) => hasFolder(vault, p));
          this.noteIndex = null;
          void this.save();
        } else if (file instanceof TFile) {
          const index = (this.noteIndex ??= noteIndex(this.data.sync));
          if (this.runs.busy) this.noteIndex = null; // the run moves files too
          const followed = renameKept(this.data.sync, oldPath, file.path, index.holding);
          const id = normalizeDoitId(this.app.metadataCache.getFileCache(file)?.frontmatter?.['doit-id']);
          const moved = fileMoved(this.data.sync, oldPath, file.path, id, index);
          if (forgetRetiredFile(this.data.sync, oldPath) || followed || moved) this.saveMoves();
        }
        this.requestSync();
      }),
    );
    this.startPolling();

    this.app.workspace.onLayoutReady(() => {
      void (async () => {
        // Whatever fails here, the gate below must open, or nothing syncs until Obsidian restarts.
        try {
          await this.onExternalSettingsChange(); // what changed while the plugin loaded
          await this.openSession();
        } catch (e) {
          this.dropSession();
          this.data.sync.lastError = errorText(e);
        }
        await this.save();
        this.refreshSettings();
        this.whenCacheResolved(() => {
          // A "Sync now" pressed while waiting runs with its notice; otherwise the first run starts on its own.
          if (!this.gate.open()) void this.runNow();
        });
      })();
    });
  }

  onunload(): void {
    // The session is left alone: an in-flight refresh must still save its rotated token, or the stored one is burned.
    this.disposed = true;
    this.requestSync.cancel();
    this.stopWaiting();
    // The run in flight stops at its next step (`stopped`); the next instance waits for it, and for the moves not saved yet.
    this.handover = handOver(this.app, Promise.all([this.runs.idle(), this.saveMoves.run()]));
  }

  /** data.json was changed by another program, usually the vault sync bringing another device's choices: they apply here at once. */
  async onExternalSettingsChange(): Promise<void> {
    if (!this.tab) return; // still loading: it is read again once the layout is ready
    let saved: Partial<PluginData> | null;
    let before: string | null;
    do {
      await this.writing.catch(() => undefined);
      before = this.written;
      try {
        saved = (await this.loadData()) as Partial<PluginData> | null;
      } catch {
        saved = null;
      }
    } while (before !== this.written); // saved here meanwhile: what was read may be older
    if (this.disposed) return;
    // Removed or damaged: the next save writes it whole again.
    if (!saved) return void (this.written = null);
    // A device on an old version may keep its state there: not this device's, and left alone.
    const { sync: _, ...shared } = saved;
    const next = withDefaults(shared);
    // Devices can spell a folder differently, and each run takes its own vault's spelling: that is no change, or they would answer each other forever.
    const same = (a: Selection, b: Selection) => lower(JSON.stringify(a)) === lower(JSON.stringify(b));
    if (same(next.selection, this.data.selection)) next.selection = this.data.selection;
    const read = JSON.stringify(sharedData(next));
    if (read === this.written) return;
    // Only something else changed: what a run changed in the selection since the last save stays.
    if (this.written !== null && same(next.selection, (JSON.parse(this.written) as PluginData).selection)) next.selection = this.data.selection;
    this.written = read;
    const { userId, pollMinutes, pendingSignIn, sync } = this.data;
    if (this.tab.typing()) next.pollMinutes = pollMinutes;
    if (pendingSignIn && pendingSignIn.state === this.signInState) next.pendingSignIn = pendingSignIn;
    // In place: a sign-in that waits for its answer holds the object. The selection is replaced, as in `applySelection`.
    for (const key of Object.keys(this.data)) if (!(key in next)) delete this.data[key as keyof PluginData];
    Object.assign(this.data, next, { sync });
    if (this.data.userId !== userId) this.legacySync = undefined; // the other account's
    if (this.session) this.otherAccount = checkAccount(this.data, this.deviceUserId, this.session.userId()).otherAccount;
    if (this.data.pollMinutes !== pollMinutes) this.startPolling();
    this.refreshSettings();
    this.requestSync(); // not at once: the files that go with the change may still be on their way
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

  isOtherAccount(): boolean {
    return this.session !== null && this.otherAccount;
  }

  /** Syncs the vault with the signed-in account from now on; the other account's folder choices go, on every device. */
  async useThisAccount(): Promise<void> {
    if (!this.session) return;
    useAccount(this.data, this.session.userId());
    this.otherAccount = false;
    this.legacySync = undefined; // the other account's
    await this.save(true);
    void this.runNow();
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
    // The account changed while the preview was open: [next] was made from a selection that is not this account's to change.
    if (this.isOtherAccount()) return void new Notice(t('noticeOtherAccount'));
    // Replaced, not assigned in place: a running sync reads its own copy (with its frozen tree), and mixing the two would plan a notebook twice.
    this.data.selection = next;
    await this.save(true);
    void this.runNow();
  }

  /** What removing that pair would make the sync upload or download elsewhere, with nothing changed yet. */
  async previewRemoval(notebookId: string, notebooks: RemoteNotebook[]): Promise<Preview> {
    while (this.runs.busy) await this.runs.idle();
    const after = JSON.parse(JSON.stringify(this.data.sync)) as SyncData;
    const { selection } = removePair(after, this.data.selection, notebookId, notebooks);
    return this.withApi((api) => previewSelection(this.syncDeps(api), selection, { after }));
  }

  /** Removes the pair of a notebook do-it no longer lists ([notebooks]), once no run is reading the state it changes. */
  async removePair(notebookId: string, notebooks: RemoteNotebook[]): Promise<void> {
    while (this.runs.busy) await this.runs.idle();
    if (this.isOtherAccount()) return void new Notice(t('noticeOtherAccount'));
    // All in memory before the first await, so no run can start in between.
    const { selection, notes } = removePair(this.data.sync, this.data.selection, notebookId, notebooks);
    for (const id of notes) void this.device.remove(id);
    await this.applySelection(selection);
  }

  heldDeleteCount(): number {
    return heldCount(this.data.sync);
  }

  /** Approves the deletes the engine held back; it sends them to the do-it Trash on this run. */
  async confirmHeldDeletes(): Promise<void> {
    confirmHeld(this.data.sync);
    await this.save(true);
    void this.runNow();
  }

  /** The user says the folder is that of its notebook, which other people read: its files go up on this run. */
  async confirmFolder(nbId: string, folder: string): Promise<void> {
    confirmFolder(this.data.sync, nbId, folder);
    await this.save(true);
    void this.runNow();
  }

  async setPollMinutes(minutes: number): Promise<void> {
    this.data.pollMinutes = clampPoll(minutes);
    await this.save(true);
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
      this.signInState = state;
      await this.save(true);
      window.open(authorizeUrl(meta, { clientId, challenge, state }));
    } catch (e) {
      new Notice(t('noticeError', { error: errorText(e) }));
    }
  }

  private async completeSignIn(params: ObsidianProtocolData): Promise<void> {
    const outcome = await completeSignIn(this.data, params, {
      persist: () => this.save(),
      exchange: (pending, code) => exchangeCode(obsidianHttp, pending.meta, { clientId: pending.clientId, code, verifier: pending.verifier }),
      start: async (tokens) => {
        await this.store.save(tokens);
        await this.openSession();
        this.data.sync.lastError = null;
        await this.save(true);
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
    await this.save(true);
  }

  private dropSession(): void {
    this.session?.dispose();
    this.session = null;
    this.api = null;
    this.sessions.bump();
  }

  private async openSession(): Promise<void> {
    this.dropSession();
    // A run still going for the previous account must end before its merge bases are cleared, or it merges against empty ones.
    await this.runs.idle();
    this.session = await Session.load({ http: obsidianHttp, store: this.store });
    if (!this.session) return;
    this.api = new PostgrestApi(obsidianHttp, this.session, { supabaseUrl: __SUPABASE_URL__, publishableKey: __SUPABASE_PUBLISHABLE_KEY__ });
    const userId = this.session.userId();
    const account = checkAccount(this.data, this.deviceUserId, userId);
    if (account.resetDevice) {
      this.data.sync = emptySyncData();
      this.noteIndex = null;
      this.device.clear();
    }
    this.deviceUserId = userId;
    this.otherAccount = account.otherAccount;
  }

  /** Revocation hit by any API user: sign out once, and only if the error belongs to the session still in use. */
  private async onApiError(e: unknown, gen: number): Promise<void> {
    if (!this.sessions.revokesCurrent(e, gen)) return;
    this.dropSession();
    new Notice(t('noticeError', { error: recordFailure(this.data.sync, true, e) }));
    await this.save();
    this.refreshSettings();
  }

  // ---- sync ----

  private startPolling(): void {
    if (this.pollId !== null) window.clearInterval(this.pollId);
    this.pollId = this.registerInterval(window.setInterval(() => void this.runNow(), this.data.pollMinutes * 60_000));
  }

  private async syncNowWithNotice(): Promise<void> {
    if (!this.session) return void new Notice(t('noticeError', { error: t('errorNotSignedIn') }));
    if (this.otherAccount) return void new Notice(t('noticeOtherAccount'));
    if (this.data.selection.pairs.length === 0) return void new Notice(t('noticeNothingSelected'));
    if (!this.gate.ready) {
      this.gate.press(() => void this.syncNowWithNotice());
      return void new Notice(t('noticeSyncWhenReady'));
    }
    if (this.runs.busy) {
      void this.runNow(); // once more after it, for what changed since it started
      return void new Notice(t('noticeSyncRunning'));
    }
    const report = await this.runNow();
    // Automatic runs show an error only in the settings; one asked for by hand is answered.
    if (this.runError !== null) new Notice(t('noticeError', { error: this.runError }));
    else if (report) new Notice(t('noticeSyncDone', { pulled: report.pulled, pushed: report.pushed }));
  }

  private runNow(): Promise<SyncReport | null> {
    if (this.disposed || !this.gate.ready) return Promise.resolve(null);
    return this.runs.request(() => this.runOnce(), () => this.api !== null && !this.disposed);
  }

  private async runOnce(): Promise<SyncReport | null> {
    this.runError = null;
    // Once more after the last untick: runSync reads and writes nothing then, but forgets what the last run synced.
    if (!this.api || this.otherAccount || (this.data.selection.pairs.length === 0 && this.data.sync.syncedNotebooks.length === 0)) return null;
    this.noteIndex = null;
    await this.saveMoves.run();
    if (!this.api) return null; // signed out meanwhile
    const gen = this.sessions.current;
    const deps: SyncDeps = { ...this.syncDeps(this.api), notify: (n) => void new Notice(t(n.key, { command: t('cmdConfirmHeldDeletes'), ...n.params })) };
    try {
      const report = await runSync(deps);
      recordSuccess(this.data.sync, gen === this.sessions.current);
      return report;
    } catch (e) {
      if (e instanceof RunStopped) return null;
      await this.onApiError(e, gen);
      // A session replaced or ended meanwhile (a revoked one has had its notice) is not this one's failure.
      const same = gen === this.sessions.current;
      const text = recordFailure(this.data.sync, same, e);
      if (same) this.runError = text;
      return null;
    } finally {
      this.runError = (await this.save()) ?? this.runError;
      this.runAfterWait();
      this.refreshSettings();
    }
  }

  private stopWaiting(): void {
    if (this.waitId !== null) window.clearTimeout(this.waitId);
    this.waitId = null;
  }

  /** The next poll can be a day away. */
  private runAfterWait(): void {
    this.stopWaiting();
    const left = this.disposed ? null : waitLeft(this.data.sync, Date.now());
    if (left !== null) this.waitId = window.setTimeout(() => this.requestSync(), left);
  }

  private syncDeps(api: PostgrestApi): Omit<SyncDeps, 'notify'> {
    return {
      api,
      vault: new ObsidianVault(this.app),
      bases: this.device,
      selection: this.data.selection,
      liveSelection: () => this.data.selection,
      data: this.data.sync,
      now: () => new Date(),
      random: randomBytes,
      persist: () => this.persist(),
      stopped: () => this.disposed,
    };
  }

  private pluginDir(): string {
    return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
  }

  /** Saves without failing the caller; answers why it could not, which the settings show, and a notice too when the user just changed something ([tell]). */
  private async save(tell = false): Promise<string | null> {
    try {
      await this.persist();
      return null;
    } catch (e) {
      const text = errorText(e);
      this.data.sync.lastError = text;
      if (tell) new Notice(t('noticeError', { error: text }));
      return text;
    }
  }

  private async persist(): Promise<void> {
    // The next instance stopped waiting and owns the state now: a late save from this one would undo its changes.
    if (this.handover?.superseded) return;
    let failed: SaveError | null = null;
    try {
      // The device first: data.json drops an earlier version's state only once this device holds it.
      await this.device.save({ userId: this.deviceUserId, sync: this.data.sync });
      this.legacySync = undefined;
    } catch (e) {
      failed = new SaveError(e);
    }
    try {
      // Also when the device failed: the folder choices are kept here.
      const content = this.fileContent();
      const text = JSON.stringify(content);
      if (text !== this.written) {
        this.written = text; // before the write: a save asked for meanwhile compares with this one
        this.writing = this.saveData(content);
        await this.writing;
      }
    } catch (e) {
      this.written = null;
      failed ??= new SaveError(e);
    }
    if (failed) throw failed;
  }

  /** What data.json should hold. */
  private fileContent(): object {
    return { ...sharedData(this.data), ...(this.legacySync ? { sync: this.legacySync } : {}) };
  }

  private refreshSettings(): void {
    this.tab?.refresh();
  }
}
