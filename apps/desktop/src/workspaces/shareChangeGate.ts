// The relay's requests that make a share, or change who has one. Ending access isn't one: it
// shows nobody a file, and it never waits.
const IN_HOME = /\/sync\/([^/]+)\/(?:shares|canvas-shares)(?:\/|$)/;
const BY_SHARE = /\/sync\/shares\/[^/]+\/(?:grants|links|undo|move-path)(?:\/|$)/;
const GIVES_NOTHING = /\/(?:revoke|disconnect|invitation-email)$/;

// How long `hold` waits for share changes already sent. Some of them have no timeout of their own.
const START_WITHIN_MS = 5_000;

/** The home a share change is for, null when the request names none, or undefined for the rest. */
function homeOfShareChange(input: Parameters<typeof fetch>[0], init?: RequestInit) {
  if ((init?.method ?? "GET").toUpperCase() === "GET") return undefined;
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  if (GIVES_NOTHING.test(pathname)) return undefined;
  const home = IN_HOME.exec(pathname)?.[1];
  if (home) return decodeURIComponent(home);
  if (!BY_SHARE.test(pathname)) return undefined;
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : null;
  const named = (body as { workspaceId?: unknown } | null)?.workspaceId;
  return typeof named === "string" ? named : null;
}

/** A share change this computer sent has no answer yet, so nobody can say who has a share. */
export class ShareChangePending extends Error {}

/**
 * Work that must see every share this computer makes in a home. `hold` starts once the changes
 * already sent have their answers, or throws ShareChangePending, and one sent meanwhile waits
 * until it ends. A share made on another computer doesn't wait.
 */
export function createShareChangeGate(send: typeof fetch) {
  const sending = new Map<Promise<Response>, string | null>();
  const holds = new Map<string, Promise<void>>();
  const inTime = async (ready: Promise<unknown>) => {
    const { promise: late, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => reject(new ShareChangePending("A share is still being made. Try again.")),
      START_WITHIN_MS,
    );
    await Promise.race([ready, late]).finally(() => clearTimeout(timer));
  };
  return {
    fetch: (async (input, init) => {
      const home = homeOfShareChange(input, init);
      if (home === undefined) return send(input, init);
      const held = () =>
        [...holds].flatMap(([at, done]) => (home === null || at === home ? [done] : []));
      for (let wait = held(); wait.length; wait = held()) await Promise.all(wait);
      const request = send(input, init);
      sending.set(request, home);
      try {
        return await request;
      } finally {
        sending.delete(request);
      }
    }) as typeof fetch,

    async hold<T>(home: string, work: () => Promise<T>): Promise<T> {
      for (let before = holds.get(home); before; before = holds.get(home)) await inTime(before);
      const { promise, resolve } = Promise.withResolvers<void>();
      holds.set(home, promise);
      try {
        const sent = [...sending].flatMap(([request, to]) =>
          to === home || to === null ? [request] : [],
        );
        await inTime(Promise.allSettled(sent));
        return await work();
      } finally {
        holds.delete(home);
        resolve();
      }
    },
  };
}
