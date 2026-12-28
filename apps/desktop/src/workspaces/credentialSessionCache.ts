export interface CredentialSessionSnapshot<Credentials> {
  credentials: Credentials | null;
  generation: number;
}

export type CredentialSessionRead<Credentials> =
  | { current: true; credentials: Credentials | null }
  | { current: false };

export class CredentialSessionCache<Credentials> {
  private credentials: Credentials | null = null;
  private generation = 0;
  private publishing: Promise<void> | null = null;

  // Serialize only the final engine operation. A dialog, a file copy or
  // the cleanup that follows a sign-out must never hold this account.
  async withAccountHeld(work: () => Promise<void>): Promise<void> {
    while (this.publishing) await this.publishing;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.publishing = promise;
    try {
      await work();
    } finally {
      this.publishing = null;
      resolve();
    }
  }

  // Start synchronously in the common case. The caller invalidates the
  // outgoing session before its first await, so no later commit can start.
  async afterPublication<T>(change: () => Promise<T>): Promise<T> {
    while (this.publishing) await this.publishing;
    return change();
  }

  // The current load, resolving to why it failed, or null.
  private ready: Promise<{ error: unknown } | null> | null = null;

  // `settled` is false only for the null a load publishes while it reads the
  // store; the load's own answer follows.
  constructor(
    private readonly onChange: (
      snapshot: CredentialSessionSnapshot<Credentials>,
      settled: boolean,
    ) => void = () => undefined,
  ) {}

  snapshot(): CredentialSessionSnapshot<Credentials> {
    return {
      credentials: this.credentials,
      generation: this.generation,
    };
  }

  /**
   * Loads once, or waits on the load already running. Resolves to why that
   * load failed, so a caller can tell an unreadable store from a sign-out;
   * null once a later load, set, or clear has replaced it.
   */
  warm(load: () => Promise<Credentials | null>): Promise<{ error: unknown } | null> {
    if (this.ready) return this.ready;
    this.refresh(load).catch(() => undefined);
    return this.ready!;
  }

  /**
   * The current credentials, loading them first if needed. Rejects with the
   * error when the store can't be read, so a caller doesn't take it as a sign-out.
   */
  async read(load: () => Promise<Credentials | null>): Promise<Credentials | null> {
    for (;;) {
      const waited = this.warm(load);
      const generation = this.generation;
      const unreadable = await waited;
      // A refresh, set, or clear replaced the load this read waited on, even
      // one that failed. Read what replaced it, not that load's error or the
      // null a refresh shows while it reads.
      if (this.generation !== generation) continue;
      if (unreadable) throw unreadable.error;
      return this.credentials;
    }
  }

  async adoptCurrent(
    load: () => Promise<Credentials | null>,
  ): Promise<CredentialSessionRead<Credentials>> {
    const generation = this.generation;
    const credentials = await load();
    while (this.publishing) await this.publishing;
    if (this.generation !== generation) return { current: false };
    if (credentials === null) {
      this.clear();
    } else {
      this.set(credentials);
    }
    return { current: true, credentials };
  }

  set(credentials: Credentials): void {
    this.generation += 1;
    this.credentials = credentials;
    this.ready = Promise.resolve(null);
    this.publish();
  }

  clear(): void {
    this.generation += 1;
    this.credentials = null;
    // A cleared cache is an explicit signed-out state. warm() must not reload
    // a credential file that logout is still removing or failed to remove.
    this.ready = Promise.resolve(null);
    this.publish();
  }

  refresh(load: () => Promise<Credentials | null>): Promise<void> {
    const generation = this.generation + 1;
    this.generation = generation;
    // Reserve the generation before the read and expose no old authority while
    // an explicit refresh decides which account is current.
    this.credentials = null;
    this.publish(false);

    const attempt = (async () => {
      const credentials = await load();
      if (this.generation !== generation) return;
      this.credentials = credentials;
      this.publish();
    })();
    const ready = attempt.then(
      () => null,
      (error: unknown) => {
        if (this.generation !== generation) return null;
        if (this.ready === ready) this.ready = null;
        return { error };
      },
    );
    this.ready = ready;
    return attempt;
  }

  private publish(settled = true): void {
    this.onChange(this.snapshot(), settled);
  }
}
