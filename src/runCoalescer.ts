/** One run at a time; a request that arrives during a run schedules exactly one more. The result adds up the run and its repeats. */
export class RunCoalescer<T> {
  private running = false;
  private again = false;
  private inFlight: Promise<unknown> = Promise.resolve();

  constructor(private readonly add: (a: T, b: T) => T) {}

  get busy(): boolean {
    return this.running;
  }

  /** `keepGoing` lets the owner stop the repeat loop (disposed, signed out) without cancelling the run in flight. */
  async request(runOnce: () => Promise<T | null>, keepGoing: () => boolean = () => true): Promise<T | null> {
    if (this.running) {
      this.again = true;
      return null;
    }
    this.running = true;
    const loop = (async () => {
      let result: T | null = null;
      try {
        do {
          this.again = false;
          const one = await runOnce();
          if (one !== null) result = result === null ? one : this.add(result, one);
        } while (this.again && keepGoing());
      } finally {
        this.running = false;
      }
      return result;
    })();
    this.inFlight = loop.catch(() => undefined);
    return loop;
  }

  /** Resolves once the run in flight (if any) has ended, whether it succeeded or threw. */
  idle(): Promise<unknown> {
    return this.inFlight;
  }
}

/** What an unloaded plugin instance leaves for the next one: its run, and whether the next one stopped waiting for it. */
export interface Handover { run: Promise<unknown>; superseded: boolean; prev?: Handover }

// Kept on the app object: a plugin reload or update evaluates the module again, so module state does not reach the next instance.
const SLOT = Symbol.for('do-it-sync.handover');
type Host = Record<symbol, Handover | undefined>;

export function handOver(host: object, run: Promise<unknown>): Handover {
  // Unloaded again while it still waited: the run it waited for is still the one to wait for.
  const prev = (host as Host)[SLOT];
  const h: Handover = { run: prev ? Promise.all([prev.run, run]) : run, superseded: false, prev };
  (host as Host)[SLOT] = h;
  return h;
}

/** Waits for the run an unloaded instance left, at most [ms] so a hung run cannot block the plugin for good, then marks it superseded. */
export async function takeOver(host: object, ms: number): Promise<void> {
  const h = (host as Host)[SLOT];
  if (!h) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([h.run.catch(() => undefined), new Promise((done) => { timer = setTimeout(done, ms); })]);
  clearTimeout(timer);
  for (let x: Handover | undefined = h; x; x = x.prev) x.superseded = true;
  if ((host as Host)[SLOT] === h) delete (host as Host)[SLOT];
}

/**
 * Whether runs may start yet (the layout and the metadata cache are ready). A press made before ("Sync now" right after a
 * reload, while the cache wait lasts) is held and run once the gate opens, instead of being dropped without a word.
 */
export class ReadyGate {
  private isOpen = false;
  private held: (() => void) | null = null;

  get ready(): boolean { return this.isOpen; }

  /** Runs [press] now when open and answers true; otherwise holds it (replacing an earlier one) and answers false. */
  press(press: () => void): boolean {
    if (this.isOpen) { press(); return true; }
    this.held = press;
    return false;
  }

  /** Opens the gate; true when a held press ran. */
  open(): boolean {
    this.isOpen = true;
    const held = this.held;
    this.held = null;
    held?.();
    return held !== null;
  }
}
