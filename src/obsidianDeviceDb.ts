import type { DeviceDb, DeviceRecord } from './deviceState';

const STATE = 'state';
const BASES = 'bases';
const RECORD = 'record';

const done = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((ok, fail) => {
    req.onsuccess = () => ok(req.result);
    req.onerror = () => fail(req.error ?? new Error('IndexedDB request failed'));
  });

async function connect(name: string): Promise<IDBDatabase> {
  const open = indexedDB.open(name, 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore(STATE);
    open.result.createObjectStore(BASES);
  };
  const db = await done(open);
  // A later version that upgrades the schema must not wait for this connection.
  db.onversionchange = () => db.close();
  return db;
}

/**
 * IndexedDB, one database per vault on this device (named by the app's id for the vault). Not localStorage: its few
 * megabytes, shared by every vault and by Obsidian itself, do not hold the bases. Not files: those travel with the vault.
 * Obsidian keeps its own metadata cache in IndexedDB on desktop and mobile, and one transaction spans both stores.
 */
export async function openDeviceDb(vaultId: string): Promise<DeviceDb> {
  const name = `do-it-sync/${vaultId}`;
  let db = connect(name);
  // iOS can close the connection while the app is in the background, and every later use of it fails: one that fails is replaced
  // and the work, a single transaction, is tried once more. The next one tries again if that fails too.
  const using = async <T>(work: (db: IDBDatabase) => Promise<T>): Promise<T> => {
    const used = db;
    try {
      return await work(await used);
    } catch {
      if (db === used) {
        void used.then((old) => old.close()).catch(() => undefined);
        db = connect(name);
      }
      return work(await db);
    }
  };
  const read = <T>(store: string, key: string) => using((c) => done(c.transaction(store).objectStore(store).get(key) as IDBRequest<T | undefined>));
  // Opened by the first read, `load`, so a failure to open is reported there.
  return {
    load: async () => (await read<DeviceRecord>(STATE, RECORD)) ?? null,
    base: async (id) => (await read<string>(BASES, id)) ?? null,
    commit: (live, bases, wipe) => {
      // Copied before anything waits: the record goes on changing, and must match [bases].
      const record = JSON.parse(JSON.stringify(live)) as DeviceRecord;
      return using((c) => new Promise((ok, fail) => {
        const tx = c.transaction([STATE, BASES], 'readwrite');
        const store = tx.objectStore(BASES);
        if (wipe) store.clear();
        for (const [id, text] of bases) {
          if (text === null) store.delete(id);
          else store.put(text, id);
        }
        tx.objectStore(STATE).put(record, RECORD);
        tx.oncomplete = () => ok();
        tx.onerror = tx.onabort = () => fail(tx.error ?? new Error('IndexedDB transaction aborted'));
      }));
    },
  };
}
