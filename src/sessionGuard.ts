import { RevokedError } from './auth';

/** Counts session changes, so an error from a replaced session cannot sign the new one out. */
export class SessionGuard {
  private n = 0;

  get current(): number {
    return this.n;
  }

  bump(): void {
    this.n++;
  }

  /** Whether `e`, raised under generation `gen`, means the session in use now was revoked. */
  revokesCurrent(e: unknown, gen: number): boolean {
    return e instanceof RevokedError && gen === this.n;
  }
}
