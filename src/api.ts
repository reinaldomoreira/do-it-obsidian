import { AuthError, RevokedError, type Session } from './auth';
import type { HttpPort, HttpResponse } from './http';

export type Role = 'owner' | 'editor' | 'viewer';
export interface RemoteNotebook { id: string; owner_id: string; name: string; parent_id: string | null; is_general: boolean;
  order_key: string; version: number; updated_at: string; deleted_at: string | null }
export interface RemoteNote { id: string; owner_id: string; notebook_id: string; title: string; content: string; is_template: boolean;
  order_key: string; version: number; created_at: string; updated_at: string; deleted_at: string | null }
export interface Cursor { updatedAt: string; id: string }
export interface NewNote { id: string; owner_id: string; notebook_id: string; title: string; content: string; order_key: string; created_at: string }
export interface NewNotebook { id: string; owner_id: string; name: string; parent_id: string | null; order_key: string; created_at: string }
/** 'stale': the row moved on. 'refused': policy or a tree guard said no. 'missing': the row is gone or no longer visible. */
export type PatchResult<T> = T | 'stale' | 'refused' | 'missing';
export interface DoitApi {
  userId(): string;
  grantWritable(): Promise<boolean>;                                   // rpc oauth_grant_writable
  listNotebooks(): Promise<RemoteNotebook[]>;                          // every visible notebook, live and deleted
  listMemberships(): Promise<{ notebook_id: string; role: Role }[]>;   // the caller's own rows
  notesSince(cursor: Cursor | null, limit: number): Promise<RemoteNote[]>; // keyset ascending by (updated_at, id)
  notesIn(notebookIds: string[]): Promise<RemoteNote[]>;               // full fetch, live and deleted, paged internally
  notesByIds(ids: string[]): Promise<RemoteNote[]>;
  insertNote(row: NewNote): Promise<RemoteNote | null>;                // null = refused by policy
  patchNote(id: string, version: number, patch: Partial<Pick<RemoteNote, 'title' | 'content' | 'notebook_id' | 'deleted_at' | 'order_key'>>): Promise<PatchResult<RemoteNote>>;
  insertNotebook(row: NewNotebook): Promise<RemoteNotebook | null>;
  patchNotebook(id: string, version: number, patch: Partial<Pick<RemoteNotebook, 'name' | 'parent_id' | 'order_key'>>): Promise<PatchResult<RemoteNotebook>>;
  /** Create or revive links. Resolves to the ids of the rows the server refused (an unreadable task or note); other rows still land. */
  upsertNoteTasks(rows: { id: string; note_id: string; task_id: string }[]): Promise<string[]>;
  softDeleteNoteTasks(ids: string[], at: string): Promise<void>;
  taskTitles(ids: string[]): Promise<Record<string, string>>;
}

export class OfflineError extends Error {}
export class ApiError extends Error {
  constructor(readonly status: number, readonly code?: string) { super(`do-it API answered HTTP ${status}${code ? ` (${code})` : ''}`); }
}

export interface ApiConfig { supabaseUrl: string; publishableKey: string }

const NOTE_COLS = 'id,owner_id,notebook_id,title,content,is_template,order_key,version,created_at,updated_at,deleted_at';
const NOTEBOOK_COLS = 'id,owner_id,name,parent_id,is_general,order_key,version,updated_at,deleted_at';
// Keeps `in.(...)` URLs well under the proxies' length limits (36-char ids).
const CHUNK = 100;
const PAGE = 200;

const chunks = <T>(xs: T[], n = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};
const query = (params: [string, string][]) => params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
const inList = (ids: string[]) => `in.(${ids.join(',')})`;
const isUnauthorized = (res: HttpResponse) => res.status === 403 || errorCode(res) === '42501';
const errorCode = (res: HttpResponse): string | undefined => {
  try {
    const c = (JSON.parse(res.text) as { code?: unknown }).code;
    return typeof c === 'string' ? c : undefined;
  } catch { return undefined; }
};
const isRefusedLink = (res: HttpResponse) => isUnauthorized(res) || res.status === 409 || errorCode(res) === '23503';
const rows = <T>(res: HttpResponse): T[] => JSON.parse(res.text || '[]') as T[];

export class PostgrestApi implements DoitApi {
  constructor(private readonly http: HttpPort, private readonly session: Session, private readonly cfg: ApiConfig) {}

  userId() { return this.session.userId(); }

  private async raw(method: 'GET' | 'POST' | 'PATCH', path: string, token: string, body?: unknown, prefer?: string): Promise<HttpResponse> {
    // The HttpPort contract: a network failure is already an OfflineError, so anything else thrown here is a bug and must not read as "offline".
    return await this.http({
      url: `${this.cfg.supabaseUrl}/rest/v1/${path}`,
      method,
      headers: {
        apikey: this.cfg.publishableKey,
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(prefer ? { prefer } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  private async token(get: () => Promise<string>): Promise<string> {
    try {
      return await get();
    } catch (e) {
      if (e instanceof RevokedError) throw e;
      if (e instanceof AuthError) throw new ApiError(e.status, e.code);
      throw e;
    }
  }

  /** Sends with the current token; a 401 forces one refresh and one retry, and a second 401 means the grant is gone. */
  private async send(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown, prefer?: string): Promise<HttpResponse> {
    let res = await this.raw(method, path, await this.token(() => this.session.accessToken()), body, prefer);
    if (res.status === 401) {
      res = await this.raw(method, path, await this.token(() => this.session.forceRefresh()), body, prefer);
      if (res.status === 401) throw new RevokedError('the server no longer accepts this sign-in');
    }
    return res;
  }

  private ensureOk(res: HttpResponse): HttpResponse {
    if (res.status < 200 || res.status >= 300) throw new ApiError(res.status, errorCode(res));
    return res;
  }

  private async get<T>(path: string): Promise<T[]> {
    return rows<T>(this.ensureOk(await this.send('GET', path)));
  }

  /** Keyset on id: a stable total order, so rows are neither skipped nor repeated while others change. */
  private async getAll<T extends { id: string }>(table: string, select: string, filters: [string, string][]): Promise<T[]> {
    const all: T[] = [];
    for (let after: string | null = null; ;) {
      const page: T[] = await this.get<T>(`${table}?${query([['select', select], ...filters, ...(after ? [['id', `gt.${after}`] as [string, string]] : []), ['order', 'id.asc'], ['limit', String(PAGE)]])}`);
      all.push(...page);
      if (page.length < PAGE) return all;
      after = page[page.length - 1]!.id;
    }
  }

  async grantWritable(): Promise<boolean> {
    const res = this.ensureOk(await this.send('POST', 'rpc/oauth_grant_writable', {}));
    return JSON.parse(res.text) === true;
  }

  listNotebooks() { return this.getAll<RemoteNotebook>('notebooks', NOTEBOOK_COLS, []); }

  async listMemberships() {
    const r = await this.getAll<{ id: string; notebook_id: string; role: Role }>('notebook_memberships', 'id,notebook_id,role', [['user_id', `eq.${this.userId()}`]]);
    return r.map(({ notebook_id, role }) => ({ notebook_id, role }));
  }

  // Strict keyset, not `updated_at=gte.T` plus de-duplication: when a whole page shares one timestamp (a bulk import),
  // gte returns the same page forever and the cursor never advances. The caller subtracts the overlap window.
  notesSince(cursor: Cursor | null, limit: number) {
    const filters: [string, string][] = cursor
      ? [['or', `(updated_at.gt.${cursor.updatedAt},and(updated_at.eq.${cursor.updatedAt},id.gt.${cursor.id}))`]]
      : [];
    return this.get<RemoteNote>(`notes?${query([['select', NOTE_COLS], ...filters, ['order', 'updated_at.asc,id.asc'], ['limit', String(limit)]])}`);
  }

  async notesIn(notebookIds: string[]) {
    const out: RemoteNote[] = [];
    for (const ids of chunks(notebookIds)) out.push(...await this.getAll<RemoteNote>('notes', NOTE_COLS, [['notebook_id', inList(ids)]]));
    return out;
  }

  async notesByIds(ids: string[]) {
    const out: RemoteNote[] = [];
    for (const c of chunks(ids)) out.push(...await this.get<RemoteNote>(`notes?${query([['select', NOTE_COLS], ['id', inList(c)]])}`));
    return out;
  }

  private async insert<T extends { id: string }>(table: string, select: string, row: { id: string }): Promise<T | null> {
    const res = await this.send('POST', `${table}?${query([['select', select]])}`, row, 'resolution=ignore-duplicates,return=representation');
    if (isUnauthorized(res)) return null;
    const [created] = rows<T>(this.ensureOk(res));
    if (created) return created;
    // ignore-duplicates answers empty when the id exists (a run that died after its insert): read it back.
    return (await this.get<T>(`${table}?${query([['select', select], ['id', `eq.${row.id}`]])}`))[0] ?? null;
  }

  insertNote(row: NewNote) { return this.insert<RemoteNote>('notes', NOTE_COLS, row); }
  insertNotebook(row: NewNotebook) { return this.insert<RemoteNotebook>('notebooks', NOTEBOOK_COLS, row); }

  private async patch<T extends { id: string; version: number }>(table: string, select: string, id: string, version: number, patch: object): Promise<PatchResult<T>> {
    const res = await this.send('PATCH', `${table}?${query([['select', select], ['id', `eq.${id}`], ['version', `eq.${version}`]])}`, patch, 'return=representation');
    // notebooks_tree_guard raises 23514 (owner_mismatch, too_deep, cycle) for a move it cannot allow.
    if (isUnauthorized(res) || (table === 'notebooks' && errorCode(res) === '23514')) return 'refused';
    const [updated] = rows<T>(this.ensureOk(res));
    if (updated) return updated;
    // No row matched: it moved on (stale), it is gone or hidden from this client (missing), or the version matched and the policy said no (refused).
    const [current] = await this.get<T>(`${table}?${query([['select', select], ['id', `eq.${id}`]])}`);
    if (!current) return 'missing';
    return current.version !== version ? 'stale' : 'refused';
  }

  // A move needs no child writes: the server's notes_cascade_notebook_id trigger re-homes note_tasks.notebook_id and
  // the attachments trigger re-derives attachments.notebook_id, so patching notes.notebook_id alone is enough.
  patchNote(id: string, version: number, patch: Parameters<DoitApi['patchNote']>[2]) { return this.patch<RemoteNote>('notes', NOTE_COLS, id, version, patch); }
  patchNotebook(id: string, version: number, patch: Parameters<DoitApi['patchNotebook']>[2]) { return this.patch<RemoteNotebook>('notebooks', NOTEBOOK_COLS, id, version, patch); }

  // Fields as NoteRepositoryImpl.save writes them. notebook_id is derived by trigger from the note (a client value is
  // overwritten); on revive of an existing link the guard trigger keeps the original owner_id and created_at is not sent.
  async upsertNoteTasks(links: { id: string; note_id: string; task_id: string }[]) {
    const owner_id = this.userId();
    const refused: string[] = [];
    const post = (rows: typeof links) => this.send('POST', `note_tasks?${query([['on_conflict', 'id']])}`,
      rows.map((l) => ({ ...l, owner_id, deleted_at: null })), 'resolution=merge-duplicates,return=minimal');
    for (const c of chunks(links)) {
      const res = await post(c);
      if (res.status >= 200 && res.status < 300) continue;
      // One row the policy hides (a purged task, another member's private one: 403/42501, or 409/23503) fails the whole
      // request, so retry row by row and skip only the refused ones.
      if (!isRefusedLink(res)) this.ensureOk(res);
      for (const l of c) {
        const one = await post([l]);
        if (isRefusedLink(one)) refused.push(l.id); else this.ensureOk(one);
      }
    }
    return refused;
  }

  async softDeleteNoteTasks(ids: string[], at: string) {
    for (const c of chunks(ids)) {
      this.ensureOk(await this.send('PATCH', `note_tasks?${query([['id', inList(c)], ['deleted_at', 'is.null']])}`, { deleted_at: at }, 'return=minimal'));
    }
  }

  async taskTitles(ids: string[]) {
    const out: Record<string, string> = {};
    for (const c of chunks(ids)) {
      for (const t of await this.get<{ id: string; title: string }>(`tasks?${query([['select', 'id,title'], ['id', inList(c)]])}`)) out[t.id] = t.title;
    }
    return out;
  }
}
