// Last synced do-it-form content per note, kept out of data.json (rewriting megabytes on every save).
// The plugin stores each in `<plugin dir>/bases/<id>.md`.
export interface BaseStore {
  get(id: string): Promise<string | null>;
  set(id: string, text: string): Promise<void>;
  remove(id: string): Promise<void>;
}
