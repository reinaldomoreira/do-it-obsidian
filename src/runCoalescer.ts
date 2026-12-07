/** One run at a time; a request that arrives during a run schedules exactly one more. */
export class RunCoalescer<T> {
  private running = false;
  private again = false;

  /** `keepGoing` lets the owner stop the repeat loop (disposed, signed out) without cancelling the run in flight. */
  async request(runOnce: () => Promise<T | null>, keepGoing: () => boolean = () => true): Promise<T | null> {
    if (this.running) {
      this.again = true;
      return null;
    }
    this.running = true;
    let result: T | null = null;
    try {
      do {
        this.again = false;
        result = await runOnce();
      } while (this.again && keepGoing());
    } finally {
      this.running = false;
    }
    return result;
  }
}
