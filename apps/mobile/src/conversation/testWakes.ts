import type { PhoneChatWake } from "@dohc/workspace-contracts/chat-wakes";
import { onTestFinished } from "vitest";
import { createServerClient } from "../server/client";
import { testServer, type Answer } from "../server/testServer";
import { createChatWakes } from "./chatWakeState";

export const wake = (sequence: number, fields: Partial<PhoneChatWake> = {}): PhoneChatWake => ({
  wakeId: `wake-${String(sequence).padStart(32, "0")}`,
  messageId: "m-1",
  threadId: "thread-1",
  generation: 1,
  state: "waiting",
  winnerLabel: null,
  agentName: "Nova",
  canRetry: false,
  ...fields,
});

export const thread = (threadId: string) => ({
  kind: "thread",
  threadId,
  groupKind: "group",
  nextBefore: null,
});
export const context = (
  conversation: unknown,
  wakes: PhoneChatWake[],
  wakeCursor: string,
): Answer => ({
  status: 200,
  body: {
    ok: true,
    cursor: "0.1.1",
    result: { ok: true, conversation, mentions: [], wakes, wakeCursor },
  },
});
export const CONTEXT = "/sync/w1/ops/chatContext";
export const waitPath = (since: string) => `/sync/w1/ops/wakeChanges?since=${since}&hold=1000`;
export const THREAD = { kind: "thread", threadId: "thread-1" } as const;
export const SHOWN = new Set(["thread-1"]);

/** A route that never answers. */
export const never = () => new Promise<Answer>(() => undefined);
export function setup() {
  const server = testServer();
  const ending = new AbortController();
  let current = true;
  const client = createServerClient({
    origin: server.origin,
    token: "tok",
    fetch: server.fetch,
    signal: ending.signal,
  });
  const wakes = createChatWakes({ signIn: { client, isCurrent: () => current }, holdMs: 1000 });
  onTestFinished(() => wakes.stop());
  return {
    server,
    wakes,
    endSignIn() {
      current = false;
      ending.abort();
    },
    callsTo: (path: string) => server.calls.filter((call) => call.path === path),
  };
}
