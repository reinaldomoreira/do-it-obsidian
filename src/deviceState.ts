import type { BaseStore } from './bases';
import type { PluginData } from './pluginData';
import { emptySyncData, type SyncData } from './state';

// The sync state and the merge bases describe the files of one device: data.json and the plugin folder travel with the
// vault (Obsidian Sync, iCloud, a copied folder) and reach another device before, or after, the files they describe.
// So both live on the device, for one vault, and are written together.

/** What this device keeps for one vault. */
export interface DeviceRecord {
  /** The account the state belongs to. */
  userId: string | null;
  sync: SyncData;
}

export interface DeviceDb {
  /** null: this device keeps nothing for this vault (first run, an earlier version, or its storage was cleared). */
  load(): Promise<DeviceRecord | null>;
  base(id: string): Promise<string | null>;
  /** Writes the record and the base changes (null: removed) in one transaction, after dropping every base if [wipe]: all or nothing. */
  commit(record: DeviceRecord, bases: ReadonlyMap<string, string | null>, wipe: boolean): Promise<void>;
}

/**
 * The merge bases of this device. A base the engine sets is held in memory until the next `save`, which writes it with the
 * state in one transaction: a crash between two writes leaves both as they were at the last save, never a state with
 * another run's bases.
 */
export class DeviceState implements BaseStore {
  private pending = new Map<string, string | null>();
  private pendingWipe = false;
  private committing = new Map<string, string | null>();
  private committingWipe = false;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly db: DeviceDb) {}

  load(): Promise<DeviceRecord | null> {
    return this.db.load();
  }

  async get(id: string): Promise<string | null> {
    if (this.pending.has(id)) return this.pending.get(id)!;
    if (this.pendingWipe) return null;
    if (this.committing.has(id)) return this.committing.get(id)!;
    if (this.committingWipe) return null;
    return this.db.base(id);
  }

  async set(id: string, text: string): Promise<void> {
    this.pending.set(id, text);
  }

  async remove(id: string): Promise<void> {
    this.pending.set(id, null);
  }

  /** Drops every base at the next save. */
  clear(): void {
    this.pending.clear();
    this.pendingWipe = true;
  }

  /** Writes [record] as it is when this save's turn comes, with every base change made until then. */
  save(record: DeviceRecord): Promise<void> {
    const next = this.chain.catch(() => undefined).then(() => this.commit(record));
    this.chain = next;
    return next;
  }

  private async commit(record: DeviceRecord): Promise<void> {
    this.committing = this.pending;
    this.committingWipe = this.pendingWipe;
    this.pending = new Map();
    this.pendingWipe = false;
    try {
      // The record is copied by the commit before its first await, together with the bases taken above.
      await this.db.commit(record, this.committing, this.committingWipe);
    } catch (e) {
      // Kept for the next save; what changed since wins.
      if (!this.pendingWipe) for (const [id, text] of this.committing) if (!this.pending.has(id)) this.pending.set(id, text);
      this.pendingWipe ||= this.committingWipe;
      throw e;
    } finally {
      this.committing = new Map();
      this.committingWipe = false;
    }
  }
}

/** data.json: what every device of the vault shares (selection, poll interval, account, client registration). */
export function sharedData(data: PluginData): Omit<PluginData, 'sync'> {
  const { sync: _, ...shared } = data;
  return shared;
}

/**
 * This device's state for the vault. With none kept here, the state an earlier version (0.1.8 and before) left in
 * data.json and the plugin folder is taken over, marked `unverified`: it may describe another device's files, so the
 * next run keeps it only if the vault matches it (see `checkTakenOver`), and otherwise starts with no state.
 */
export async function loadDeviceState(
  device: DeviceState,
  legacy: { sync?: SyncData; userId?: string },
  legacyBase: (id: string) => Promise<string | null>,
): Promise<DeviceRecord> {
  const own = await device.load();
  if (own) return own;
  if (!legacy.sync) return { userId: null, sync: emptySyncData() };
  const sync: SyncData = { ...emptySyncData(), ...legacy.sync, unverified: true };
  for (const id of Object.keys(sync.notes)) {
    const base = await legacyBase(id);
    if (base !== null) await device.set(id, base);
  }
  return { userId: legacy.userId ?? null, sync };
}
