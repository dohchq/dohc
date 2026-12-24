import { randomUUID } from "node:crypto";

/** Whose work a window shows: an account, as its server and user id, or nobody. */
export interface WindowAccountAnswer {
  account: string | null;
  /** The account's session ran out. What it left unfinished is still its own. */
  expired: boolean;
  relay: string | null;
  /** Rises each time the account changes, so a window that hears A twice knows B came between. */
  changes: number;
  /** Rises with each answer, so a window drops one that arrives late. */
  answer: number;
}

/**
 * The account every window works for. Main alone decides it: a session that ran out is still its account's, a
 * sign-in changes nothing until it finishes, and only signing out, or a sign-in that left no credentials, is nobody.
 */
export class WindowAccount {
  private account: string | null = null;
  private expired = false;
  private relay: string | null = null;
  private changes = 0;
  private answers = 0;
  private token = randomUUID();
  // A sign-in since the last settled answer, and whether credentials came after the last one started.
  private signIn: "none" | "waiting" | "found" = "none";
  private told: number | null = null;

  /** The credentials main holds now. Null is a session that ran out, until `signedOut` or `settled` says more. */
  held(credentials: { key: string; relay: string | null } | null): void {
    if (!credentials) return this.become(this.account, this.account !== null, this.relay);
    if (this.signIn === "waiting") this.signIn = "found";
    this.become(credentials.key, false, credentials.relay);
  }

  signedOut(): void {
    this.become(null, false, null);
  }

  signInStarted(): void {
    this.signIn = "waiting";
  }

  /** The last session change under way ended. A sign-in that found no credentials replaced the old ones on disk. */
  settled(): void {
    if (this.signIn === "waiting") this.signedOut();
    this.signIn = "none";
  }

  is(key: string): boolean {
    return this.account === key;
  }

  tell(): WindowAccountAnswer {
    this.told = this.changes;
    const { account, expired, relay, changes } = this;
    return { account, expired, relay, changes, answer: ++this.answers };
  }

  /** An account was found after a window heard there was none. */
  get untold(): boolean {
    return this.told !== null && this.told !== this.changes;
  }

  /** For discarding in a copy that opened with nobody signed in, until who is signed in changes. */
  copyToken(): string | null {
    return this.account === null || this.expired ? this.token : null;
  }

  takes(token: string): boolean {
    return token === this.copyToken();
  }

  private become(account: string | null, expired: boolean, relay: string | null): void {
    if (account !== this.account) this.changes++;
    if (account !== this.account || expired !== this.expired) this.token = randomUUID();
    this.account = account;
    this.expired = expired;
    this.relay = relay;
  }
}
