/** Tells whoever waits on a key that something under it changed. */
export class ChangeSignals {
  private readonly listeners = new Map<string, Set<() => void>>();

  signal(key: string): void {
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  subscribe(key: string, listener: () => void): () => void {
    const listeners = this.listeners.get(key) ?? new Set<() => void>();
    this.listeners.set(key, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(key);
    };
  }
}
