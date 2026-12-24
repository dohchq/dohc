import { afterEach, expect, it, vi } from "vitest";
import {
  appendLog,
  chatChannelCreate,
  chatThreadCreate,
  claimWorkspace,
  closeTestStorages,
  resolveTestAccountSession,
  sequenced,
  testHandler,
  testStorage,
} from "@dohc/sync-relay/testing";
import { PhoneWakeChanges, type AgentRunReport } from "@dohc/workspace-contracts/chat-wakes";
import { RelayUnauthorizedError } from "@dohc/workspace-contracts/relay";
import { createAgentRunReports } from "./agentRunReports";
import { ChatWakeBusyError, createChatWakeClient } from "./chatWakeClient";
import type { ChatWakeSession } from "./chatWakeLifetime";

afterEach(closeTestStorages);

const run = {
  workspaceId: "trip",
  agentId: "nova",
  runId: "run-1",
  threadId: "thread-1",
  messageId: "message-1",
  startedAtMs: 100,
};
const { workspaceId: _workspaceId, ...sent } = run;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function computer() {
  const puts: Array<{ workspaceId: string; report: AgentRunReport; signal: AbortSignal }> = [];
  const state = { current: true, signedIn: true, synced: ["trip"] };
  const unauthorized = vi.fn();
  const log = vi.fn();
  let answer: () => Promise<void> = async () => {};
  const reports = createAgentRunReports({
    session: () =>
      state.signedIn
        ? ({
            account: { scope: "ana", userId: "ana", installId: "mac" },
            relay: { baseUrl: "https://relay.test", token: "secret" },
            isCurrent: () => state.current,
            unauthorized,
          } satisfies ChatWakeSession)
        : null,
    workspaces: () => state.synced,
    client: () => ({
      reportRun: (workspaceId, report, signal) => {
        puts.push({ workspaceId, report, signal });
        return answer();
      },
    }),
    log,
  });
  return {
    reports,
    puts,
    state,
    unauthorized,
    log,
    answers: (next: () => Promise<void>) => (answer = next),
  };
}

it("reports a run only while its workspace syncs through the account signed in now", async () => {
  const { reports, puts, state } = computer();
  reports.report(run);
  expect(puts).toMatchObject([{ workspaceId: "trip", report: { installId: "mac", ...sent } }]);
  // Paused sync takes the workspace off the session's list, as it keeps the run's Notice here.
  state.synced = [];
  reports.report(run);
  state.synced = ["trip"];
  state.current = false;
  reports.report(run);
  state.current = true;
  state.signedIn = false;
  reports.report(run);
  expect(puts).toHaveLength(1);
  state.signedIn = true;
  reports.report(run);
  expect(puts).toHaveLength(2);
});

it("lets the next report take the place of one still in flight, even when it isn't sent", async () => {
  const { reports, puts, state, answers, log } = computer();
  answers(() => new Promise(() => {}));
  reports.report(run);
  reports.report({ ...run, runId: "run-2" });
  expect(puts.map((put) => put.signal.aborted)).toEqual([true, false]);
  state.synced = [];
  reports.report({ ...run, runId: "run-2" });
  expect(puts.map((put) => put.signal.aborted)).toEqual([true, true]);
  state.synced = ["trip"];
  const cancel = reports.report({ ...run, runId: "run-3" });
  cancel();
  expect(puts.at(-1)!.signal.aborted).toBe(true);
  await settle();
  expect(log).not.toHaveBeenCalled();
});

it("stays quiet with a server that has no such route, logs a failure once a run, and ends a refused sign-in", async () => {
  const older: string[] = [];
  const client = createChatWakeClient({
    relay: {
      baseUrl: "https://relay.test",
      token: "secret",
      fetch: async (input, init) => {
        older.push(`${init?.method} ${String(input)}`);
        return new Response("{}", { status: 404 });
      },
    },
  });
  const { reports, puts, state, answers, unauthorized, log } = computer();
  answers(() =>
    client.reportRun("trip", { installId: "mac", ...sent }, new AbortController().signal),
  );
  reports.report(run);
  await vi.waitFor(() =>
    expect(older).toEqual(["PUT https://relay.test/sync/workspaces/trip/runs"]),
  );
  await settle();
  // A server updated during the run hears the next one.
  reports.report(run);
  expect(puts).toHaveLength(2);
  await settle();
  expect(log).not.toHaveBeenCalled();

  answers(async () => {
    throw new ChatWakeBusyError();
  });
  reports.report({ ...run, runId: "run-3" });
  await settle();
  answers(async () => {
    throw new RelayUnauthorizedError();
  });
  reports.report({ ...run, runId: "run-3" });
  await settle();
  expect([unauthorized.mock.calls.length, log.mock.calls.length]).toEqual([1, 0]);
  answers(async () => {
    throw new Error("offline");
  });
  state.synced = ["trip", "diary"];
  for (const runId of ["run-3", "run-3", "run-4"]) {
    reports.report({ ...run, runId });
    reports.report({ ...run, workspaceId: "diary", runId: "run-5" });
    await settle();
  }
  expect(log, "run-3, run-4 and run-5").toHaveBeenCalledTimes(3);
});

it("shows on the relay what this computer declared and reported, by the names both use", async () => {
  const storage = await testStorage();
  const handler = testHandler(storage, {
    resolveAccountSession: resolveTestAccountSession,
    resolvePhoneCapableAccountSession: resolveTestAccountSession,
  });
  await claimWorkspace(handler, "ana", "trip");
  await appendLog(
    handler,
    "ana",
    "trip",
    sequenced([chatChannelCreate("general"), chatThreadCreate("thread-1", "general")]),
  );
  const client = createChatWakeClient({
    relay: {
      baseUrl: "https://relay.test",
      token: "user:ana",
      fetch: async (input, init) => await handler(new Request(input, init)),
    },
  });
  const { signal } = new AbortController();
  await client.replaceRunners(
    "trip",
    {
      installId: "mac",
      computerLabel: "Mac",
      runners: [{ agentId: "nova", displayName: "Nova", enabled: true }],
    },
    signal,
  );
  await client.reportRun("trip", { installId: "mac", ...sent }, signal);
  const response = await handler(
    new Request("https://relay.test/sync/trip/ops/wakeChanges?runs=", {
      headers: { authorization: "Bearer phone:ana" },
    }),
  );
  expect(PhoneWakeChanges.parse(await response.json()).runs!.active).toMatchObject([
    { runId: "run-1", threadId: "thread-1", agentName: "Nova" },
  ]);
});
