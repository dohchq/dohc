export type SendState = { readonly sending: boolean; readonly failure: string | null };
const RESTING: SendState = { sending: false, failure: null };

export interface NeedsYouSends {
  of(id: string): SendState;
  /** Starts a send and gives what ends it, or null while another for this question is on its way. */
  begin(id: string): ((failure?: string | null) => void) | null;
  subscribe(listener: () => void): () => void;
}

/** Answers on their way. They outlive a card, so closing the list mid-send can't send one twice or hide a failure. */
export function createNeedsYouSends(): NeedsYouSends {
  const states = new Map<string, SendState>();
  const listeners = new Set<() => void>();
  const set = (id: string, state: SendState | null) => {
    if (state) states.set(id, state);
    else states.delete(id);
    for (const listener of listeners) listener();
  };
  return {
    of: (id) => states.get(id) ?? RESTING,
    begin(id) {
      if (states.get(id)?.sending) return null;
      set(id, { sending: true, failure: null });
      return (failure = null) => set(id, failure === null ? null : { sending: false, failure });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
