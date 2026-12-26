import type { AccountState, SignIn } from "../server/account";
import { createServerClient } from "../server/client";
import { createOutbox, type Outbox, type OutboxState } from "../server/outbox";
import type { KeptDisk } from "../server/testKeptDisk";
import type { testServer, Answer } from "../server/testServer";
export const READY: OutboxState = {
  status: "ready",
  records: [],
  unreadable: [],
  deletion: "none",
  unconfirmed: [],
};
export const ops = (result: unknown): Answer => ({
  status: 200,
  body: { ok: true, result, cursor: "0.1.1" },
});
export function launch(disk: KeptDisk, server: ReturnType<typeof testServer>): Outbox {
  const outbox = createOutbox({
    store: disk.launch(),
    sleep: (_ms, signal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("cut")))),
  });
  const signIn: SignIn = {
    origin: server.origin,
    userId: "u-1",
    email: "u-1@example.com",
    isCurrent: () => true,
    accountName: async () => "Ice",
    client: createServerClient({
      origin: server.origin,
      token: "tok-1",
      fetch: server.fetch,
      signal: new AbortController().signal,
      onSignedOut: () => undefined,
    }),
  };
  const state: AccountState = { status: "signed-in", signIn };
  outbox.follow({ state: () => state, subscribe: () => () => undefined });
  return outbox;
}
