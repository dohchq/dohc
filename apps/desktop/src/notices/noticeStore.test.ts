import { open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TokenBucketLimiter } from "@dohc/service-http";
import {
  claimWorkspace,
  closeTestStorages,
  inspectDatabase,
  storagePath,
  createShare,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "@dohc/sync-relay/testing";
import type { SyncRelayHandler } from "@dohc/sync-relay";
import type { SyncRelayStorage } from "@dohc/sync-relay/storage";
import { type NoticeReach } from "@dohc/workspace-contracts/relay";
import { type NoticeRef } from "../ipc/bridgeContract";
import {
  RETRY_ELSEWHERE,
  retryAutomationRun,
  retryFromFailureNotice,
  sendFailureNotices,
  switcherNameFor,
} from "../automations/automationNotices";
import {
  createAutomationWakeConsumer,
  createAutomationWakeIntents,
} from "../automations/automationWakeIntents";
import { createTestScratch } from "../workspaces/testTemp";
import { deferred } from "../testing/deferred";
import { NoticeNotSentError } from "@dohc/automation-executor/automation-chat";
import {
  createNoticeStore,
  type NoticeAccount,
  type NoticeStore,
  type PostNoticeInput,
} from "./noticeStore";

const REASON_SHA256 = "a".repeat(64);

afterEach(closeTestStorages);

describe("Notice save durability", () => {
  it.each(["account"] as const)(
    "reloads the %s list after postNotice fails to sync the directory",
    async (where: "local" | "account") => {
      const server = await relay();
      server.online = false;
      let fail = false;
      const error = new Error("directory sync failed");
      const laptop = await computer(where === "local" ? null : account(server, "ana"), {
        fileOperations: {
          platform: "linux",
          open: async (path, flags, mode) => {
            if (flags === "r")
              return {
                writeFile: async () => {},
                sync: async () => {
                  if (fail) throw error;
                },
                close: async () => {},
              };
            return open(path, flags, mode);
          },
        },
      });
      await laptop.store.postNotice(notice({ noticeId: "first" }));
      await laptop.store.sync();
      fail = true;
      await expect(laptop.store.postNotice(notice({ noticeId: "second" }))).rejects.toBe(error);
      fail = false;
      await laptop.store.postNotice(notice({ noticeId: "third" }));
      await laptop.store.sync();
      const restarted = await computer(laptop.signedIn, { directory: laptop.directory });
      expect((await restarted.store.list()).notices.map((row) => row.noticeId).sort()).toEqual([
        "first",
        "second",
        "third",
      ]);
    },
  );

  it.each(["account"] as const)(
    "rejects a failed %s temp sync, preserves the old file, and permits retry",
    async (where: "local" | "account") => {
      const server = await relay();
      server.online = false;
      let fail = false;
      const error = new Error("sync failed");
      const close = vi.fn();
      const laptop = await computer(where === "local" ? null : account(server, "ana"), {
        fileOperations: {
          open: async (...args) => {
            const handle = await open(...args);
            return {
              writeFile: handle.writeFile.bind(handle),
              sync: async () => {
                if (fail) throw error;
                await handle.sync();
              },
              close: async () => {
                close();
                await handle.close();
              },
            };
          },
        },
      });
      await laptop.store.postNotice(notice({ noticeId: "first" }));
      await laptop.store.sync();
      const name = (await readdir(laptop.directory)).find((entry) => entry.endsWith(".json"))!;
      const prior = await readFile(join(laptop.directory, name), "utf8");
      close.mockClear();
      fail = true;
      await expect(laptop.store.postNotice(notice({ noticeId: "failed:0" }))).rejects.toBe(error);
      expect(close).toHaveBeenCalledOnce();
      expect(await readFile(join(laptop.directory, name), "utf8")).toBe(prior);
      expect(await readdir(laptop.directory)).toEqual([name]);
      expect((await laptop.store.list()).notices.map((row) => row.noticeId)).toEqual(["first"]);
      fail = false;
      await laptop.store.postNotice(notice({ noticeId: "failed:0" }));
      await laptop.store.sync();
      expect(
        (
          await computer(laptop.signedIn, { directory: laptop.directory }).then((c) =>
            c.store.list(),
          )
        ).notices,
      ).toHaveLength(2);
    },
  );
});

const WORKSPACE = "workspace-trip";
let clock = 10_000;

interface Relay {
  handler: SyncRelayHandler;
  storage: SyncRelayStorage;
  online: boolean;
  // Answers 404 for every notice route, as a server older than the list does.
  outdated: boolean;
  // Posts of notices fail in transit; marks still go.
  failPosts: boolean;
  // Posts of notices are refused, as the relay refuses a settled skipped notice.
  refusePosts?: boolean;
  losePostReplies?: boolean;
  failPulls: boolean;
  // Runs, and is awaited, as each request leaves.
  onRequest?: (request: Request) => void | Promise<void>;
  // Runs, and is awaited, after the relay answers and before the answer reaches the store.
  onAnswer?: (request: Request) => void | Promise<void>;
}

async function relay(overrides: HandlerOverrides = {}): Promise<Relay> {
  clock = 10_000;
  const storage = await testStorage();
  const handler = testHandler(storage, {
    nowMs: () => clock,
    lookupUserDisplayName: (userId) => `Name ${userId}`,
    ...overrides,
  });
  await claimWorkspace(handler, "owner", WORKSPACE);
  return { handler, storage, online: true, outdated: false, failPosts: false, failPulls: false };
}

function account(server: Relay, userId: string): NoticeAccount {
  return {
    key: `https://server.test#https://relay.test#${userId}`,
    userId,
    relay: {
      baseUrl: "https://relay.test",
      token: `user:${userId}`,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        await server.onRequest?.(request);
        const path = new URL(request.url).pathname;
        const failing =
          request.method === "POST"
            ? server.failPosts && path === "/sync/notices"
            : server.failPulls;
        if (!server.online || failing) throw new TypeError("fetch failed");
        if (server.refusePosts && request.method === "POST" && path === "/sync/notices") {
          return Response.json(
            { ok: false, error: "refused", code: "notice_refused" },
            { status: 403 },
          );
        }
        if (server.outdated && path.startsWith("/sync/notices")) {
          return Response.json(
            { ok: false, error: "not found", code: "not_found" },
            { status: 404 },
          );
        }
        const answer = await server.handler(request);
        await server.onAnswer?.(request);
        if (server.losePostReplies && request.method === "POST" && path === "/sync/notices")
          throw new TypeError("fetch failed");
        return answer;
      },
    },
  };
}

interface Computer {
  store: NoticeStore;
  directory: string;
  changes: number;
  signedIn: NoticeAccount | null;
  generation: number;
  reach: Map<string, NoticeReach>;
  onReach?: () => void;
  onAccountRead?: () => void;
  onChanged?: () => void;
}

function switchTo(computer: Computer, signedIn: NoticeAccount | null): void {
  computer.signedIn = signedIn;
  computer.generation += 1;
}

async function computer(
  signedIn: NoticeAccount | null,
  options: {
    directory?: string;
    outboxPostLimit?: number;
    installId?: string;
    onPersonalAgentsRevision?: Parameters<typeof createNoticeStore>[0]["onPersonalAgentsRevision"];
    refusalNotices?: Parameters<typeof createNoticeStore>[0]["refusalNotices"];
    dismissRefusal?: Parameters<typeof createNoticeStore>[0]["dismissRefusal"];
    fileOperations?: Parameters<typeof createNoticeStore>[0]["fileOperations"];
  } = {},
): Promise<Computer> {
  const state: Computer = {
    directory: options.directory ?? (await createTestScratch("notices-")),
    changes: 0,
    signedIn,
    generation: 0,
    reach: new Map([[WORKSPACE, { workspaceId: WORKSPACE }]]),
    store: undefined as unknown as NoticeStore,
  };
  state.store = createNoticeStore({
    directory: state.directory,
    session: async () => {
      const account = state.signedIn;
      const generation = state.generation;
      if (!account) return null;
      return {
        get account() {
          state.onAccountRead?.();
          return account;
        },
        isCurrent: () => state.generation === generation,
        reachFor: (workspaceId) => {
          state.onReach?.();
          return state.reach.get(workspaceId) ?? null;
        },
      };
    },
    installId: () => options.installId ?? "install-a",
    onChanged: () => {
      state.changes += 1;
      state.onChanged?.();
    },
    nowMs: () => clock,
    onPersonalAgentsRevision: options.onPersonalAgentsRevision,
    refusalNotices: options.refusalNotices,
    dismissRefusal: options.dismissRefusal,
    fileOperations: options.fileOperations,
    ...(options.outboxPostLimit === undefined ? {} : { outboxPostLimit: options.outboxPostLimit }),
  });
  return state;
}

function notice(overrides: Partial<PostNoticeInput> = {}): PostNoticeInput {
  return {
    workspaceId: WORKSPACE,
    noticeId: "agent-run:1",
    kind: "agent-run",
    title: "Your agent finished",
    body: "Planned day 2.",
    ...overrides,
  };
}

async function titles(computer: Computer): Promise<string[]> {
  return (await computer.store.list()).notices.map(
    (row) => `${row.store}:${row.title}${row.readAtMs === null ? "" : " (read)"}`,
  );
}

describe("Notices passes requested by a shared view", () => {
  it("drops a late missing-route response instead of moving Notices into another account's local list", async () => {
    const server = await relay();
    server.outdated = true;
    const recipient = await computer(account(server, "owner"));
    const started = deferred();
    const release = deferred();
    server.onRequest = async () => {
      started.resolve();
      await release.promise;
    };
    let current = true;
    const syncing = recipient.store.sync(() => current);
    await started.promise;
    current = false;
    switchTo(recipient, account(server, "ben"));
    release.resolve();
    await syncing;
    expect(recipient.changes).toBe(0);
    expect((await recipient.store.list()).notices).toEqual([]);
  });

  it.each(["account"] as const)(
    "drops a late pull after the %s changes without starting a pass for another account",
    async (change) => {
      const server = await relay();
      const signedIn = account(server, "owner");
      const owner = await computer(signedIn);
      await owner.store.postNotice(notice());
      await owner.store.sync();
      const recipient = await computer(signedIn);
      const started = deferred();
      const response = deferred<Response>();
      const fetch = signedIn.relay.fetch!;
      signedIn.relay.fetch = async (input, init) => {
        const result = await fetch(input, init);
        started.resolve();
        return response.promise.then(() => result);
      };
      let current = true;
      const changes = recipient.changes;
      const syncing = recipient.store.sync(() => current);
      await started.promise;
      current = false;
      if (change === "account") switchTo(recipient, account(server, "ben"));
      response.resolve(Response.json({}));
      await syncing;
      expect(recipient.changes).toBe(changes);
      expect((await recipient.store.list()).notices).toEqual([]);
      switchTo(recipient, signedIn);
      expect((await recipient.store.list()).notices).toEqual([]);
    },
  );
});

function shareNotice(shareId: string) {
  return expect.objectContaining({
    store: "account",
    noticeId: "from:owner:share-received:grant-0",
    kind: "share-received",
    recipientShareId: shareId,
    target: { share: shareId },
    readAtMs: null,
  });
}

describe("notices on one person's computers", () => {
  it("reaches the person's other computer and carries read and dismissed back", async () => {
    const server = await relay();
    const laptop = await computer(account(server, "ana"));
    const desktop = await computer(account(server, "ana"));

    await laptop.store.postNotice(notice());
    expect(await titles(laptop)).toEqual(["account:Your agent finished"]);
    await laptop.store.sync();
    await desktop.store.sync();
    expect((await desktop.store.list()).notices).toEqual([
      expect.objectContaining({
        store: "account",
        noticeId: "agent-run:1",
        kind: "agent-run",
        workspaceId: WORKSPACE,
        recipientShareId: null,
        senderKind: "agent",
        senderLabel: "Name ana",
        body: "Planned day 2.",
        target: {},
        createdAtMs: 10_000,
        readAtMs: null,
      }),
    ]);
    expect(desktop.changes).toBe(1);

    clock = 11_000;
    await desktop.store.mark(
      [{ store: "account", noticeId: "agent-run:1" }],
      "read",
      desktop.signedIn?.key ?? null,
    );
    expect(await titles(desktop)).toEqual(["account:Your agent finished (read)"]);
    await desktop.store.sync();
    await laptop.store.sync();
    expect(await titles(laptop)).toEqual(["account:Your agent finished (read)"]);

    await laptop.store.mark(
      [{ store: "account", noticeId: "agent-run:1" }],
      "dismissed",
      laptop.signedIn?.key ?? null,
    );
    expect((await laptop.store.list()).notices).toEqual([]);
    await laptop.store.sync();
    await desktop.store.sync();
    expect((await desktop.store.list()).notices).toEqual([]);
  });

  it("marks nothing in the account signed in now for a list shown for another", async () => {
    const server = await relay();
    const laptop = await computer(account(server, "ana"));
    await laptop.store.postNotice(notice());
    laptop.reach.clear();
    await laptop.store.postNotice(notice({ noticeId: "here", title: "Here" }));
    await laptop.store.sync();
    const shown = await laptop.store.list();
    expect(shown.account).toBe(laptop.signedIn?.key);

    switchTo(laptop, account(server, "ben"));
    laptop.reach.set(WORKSPACE, { workspaceId: WORKSPACE });
    await laptop.store.postNotice(notice());
    await laptop.store.sync();
    await laptop.store.mark(
      shown.notices.map(({ store, noticeId }) => ({ store, noticeId })),
      "read",
      shown.account,
    );

    expect((await titles(laptop)).sort()).toEqual([
      "account:Your agent finished",
      "local:Here (read)",
    ]);
    expect((await laptop.store.list()).account).toBe(laptop.signedIn?.key);
  });
});

describe("notices that stay on this computer", () => {
  it("keeps notices local with nobody signed in or for a workspace the account does not sync", async () => {
    const server = await relay();
    const signedOut = await computer(null);
    await signedOut.store.postNotice(notice());
    const elsewhere = await computer(account(server, "ana"));
    elsewhere.reach.clear();
    await elsewhere.store.postNotice(notice({ noticeId: "agent-run:2" }));
    // Naming yourself does not need the workspace to sync.
    await elsewhere.store.postNotice(notice({ noticeId: "agent-run:3", recipientUserId: "ana" }));
    await elsewhere.store.sync();

    expect(await titles(signedOut)).toEqual(["local:Your agent finished"]);
    expect(await titles(elsewhere)).toEqual([
      "local:Your agent finished",
      "local:Your agent finished",
    ]);
    const other = await computer(account(server, "ana"));
    await other.store.sync();
    expect((await other.store.list()).notices).toEqual([]);

    await signedOut.store.mark(
      [{ store: "local", noticeId: "agent-run:1" }],
      "read",
      signedOut.signedIn?.key ?? null,
    );
    expect(await titles(signedOut)).toEqual(["local:Your agent finished (read)"]);
    await signedOut.store.mark(
      [{ store: "local", noticeId: "agent-run:1" }],
      "dismissed",
      signedOut.signedIn?.key ?? null,
    );
    expect((await signedOut.store.list()).notices).toEqual([]);
    await signedOut.store.postNotice(notice());
    expect((await signedOut.store.list()).notices).toEqual([]);
  });
});

describe("notices while the signed-in account changes", () => {
  it("stops sending once the account changes during a pass", async () => {
    const server = await relay();
    const laptop = await computer(account(server, "ana"));
    server.online = false;
    await laptop.store.postNotice(notice({ noticeId: "one", title: "One" }));
    await laptop.store.postNotice(notice({ noticeId: "two", title: "Two" }));
    await laptop.store.sync();

    server.online = true;
    server.onRequest = () => {
      server.onRequest = undefined;
      switchTo(laptop, null);
    };
    await laptop.store.sync();
    const other = await computer(account(server, "ana"));
    await other.store.sync();
    expect((await other.store.list()).notices.map((row) => row.noticeId)).toEqual(["one"]);
  });
});

describe("notices for another person", () => {
  it("sends to someone who can read the target and reports a refusal", async () => {
    const server = await relay({ noticePostRateLimiter: new TokenBucketLimiter(2, 0.001, 10) });
    const shareId = await createShare(server.handler, "owner", WORKSPACE, {
      paths: ["trip"],
      recipientUserId: "ana",
    });
    const owner = await computer(account(server, "owner"));
    const ana = await computer(account(server, "ana"));
    const failed = notice({
      noticeId: "automation-failed:run-1",
      kind: "automation-failed",
      title: "Stamp the finish date failed",
      target: { path: "trip/tasks" },
      recipientUserId: "ana",
    });

    await owner.store.postNotice(failed);
    await ana.store.sync();
    expect((await ana.store.list()).notices).toEqual([
      expect.objectContaining({
        store: "account",
        noticeId: "from:owner:automation-failed:run-1",
        workspaceId: null,
        recipientShareId: shareId,
        senderLabel: "Name owner",
        senderKind: "automation",
        target: { path: "trip/tasks" },
      }),
      shareNotice(shareId),
    ]);
    expect((await owner.store.list()).notices).toEqual([]);

    await ana.store.mark(
      [{ store: "account", noticeId: "from:owner:automation-failed:run-1" }],
      "read",
      ana.signedIn?.key ?? null,
    );
    await ana.store.sync();
    expect(await titles(ana)).toEqual([
      "account:Stamp the finish date failed (read)",
      "account:Name owner (owner@dohc.test) shared a folder or file with you",
    ]);

    await expect(
      owner.store.postNotice({ ...failed, noticeId: "x", target: { path: "budget" } }),
    ).rejects.toThrow(new NoticeNotSentError("This person cannot open what the Notice points to."));
    await expect(owner.store.postNotice({ ...failed, noticeId: "y" })).rejects.toThrow(
      new NoticeNotSentError(
        "Too many Notices went to other people. Wait a minute, then try again.",
      ),
    );
    owner.reach.clear();
    await expect(owner.store.postNotice({ ...failed, noticeId: "z" })).rejects.toBeInstanceOf(
      NoticeNotSentError,
    );

    expect(server.storage.revokeShare(shareId, clock)).toBe(true);
    await ana.store.sync();
    expect((await ana.store.list()).notices).toEqual([
      expect.objectContaining({ title: "Stamp the finish date failed", target: null }),
      expect.objectContaining({
        noticeId: "from:owner:share-received:grant-0",
        kind: "share-received",
        target: null,
        readAtMs: null,
      }),
    ]);
  });
});

it("rebuilds refusal Notices from the engine and keeps read marks across restart", async () => {
  let pending = [
    {
      noticeId: "sync-refusal-a",
      originId: "peer",
      originSeq: 1,
      refusalCoordinates: [{ originId: "peer", originSeq: 1, reasonSha256: REASON_SHA256 }],
      reason: "plaintext projection exceeds limit",
      document: {
        versionId: "main",
        path: "doc.md",
        objectId: "object-a",
        lineageClaimId: "inactive",
        conflictId: "review",
      },
    },
  ];
  const refusalNotices = async () => [{ workspaceId: WORKSPACE, notices: pending }];
  let failDismiss = false;
  const dismissRefusal = async (workspaceId: string, noticeId: string) => {
    expect(workspaceId).toBe(WORKSPACE);
    if (failDismiss) throw new Error("engine unavailable");
    pending = pending.filter((row) => row.noticeId !== noticeId);
  };
  const first = await computer(null, { refusalNotices, dismissRefusal });
  const [notice] = (await first.store.list()).notices;
  expect(notice).toMatchObject({
    kind: "sync-refusal",
    workspaceId: WORKSPACE,
    target: { path: "doc.md" },
  });
  expect(notice!.body).toContain("Open its conflict and choose a copy.");
  expect(notice!.detail).toContain("Object: object-a\nLineage: inactive");
  await first.store.mark([notice!], "read", null);
  clock += 365 * 24 * 60 * 60_000;
  const restarted = await computer(null, {
    directory: first.directory,
    refusalNotices,
    dismissRefusal,
  });
  expect((await restarted.store.list()).notices[0]!.readAtMs).not.toBeNull();
  failDismiss = true;
  await expect(restarted.store.mark([notice!], "dismissed", null)).rejects.toThrow(
    "engine unavailable",
  );
  expect((await restarted.store.list()).notices).toHaveLength(1);
  failDismiss = false;
  await restarted.store.mark([notice!], "dismissed", null);
  const again = await computer(null, {
    directory: first.directory,
    refusalNotices,
    dismissRefusal,
  });
  expect((await again.store.list()).notices).toEqual([]);
});

it("rejects a refusal dismissal without shown coordinates", async () => {
  const dismissRefusal = vi.fn(async () => {});
  const first = await computer(null, {
    dismissRefusal,
    refusalNotices: async () => [
      {
        workspaceId: WORKSPACE,
        notices: [
          {
            noticeId: "refusal",
            originId: "peer",
            originSeq: 1,
            refusalCoordinates: [{ originId: "peer", originSeq: 1, reasonSha256: REASON_SHA256 }],
            reason: "Review this file",
            document: null,
          },
        ],
      },
    ],
  });
  const [shown] = (await first.store.list()).notices;
  await expect(
    first.store.mark([{ ...shown!, refusalCoordinates: [] }], "dismissed", null),
  ).rejects.toThrow("dohc could not dismiss this Notice. Try again.");
  expect(dismissRefusal).not.toHaveBeenCalled();
  expect((await first.store.list()).notices).toHaveLength(1);
});

describe("automation notices reach the people involved", () => {
  const AUTOMATION = "collection:object-tasks#stamp";
  const failure = (generation: number, claimId = "atc_1") => ({
    automationId: AUTOMATION,
    claimId,
    neverStarted: false,
    chainStopped: false,
    error: "The record is open elsewhere",
    updatedAtMs: 1_000,
    generation,
    datasetInstance: null,
  });
  const report = (
    generation: number,
    options: { replaces?: ReturnType<typeof failure>; startedBy?: string; claimId?: string } = {},
  ) => ({
    failure: failure(generation, options.claimId),
    name: "Stamp the finish date",
    collectionPath: "trip/tasks",
    startedBy: options.startedBy ?? null,
    replaces: options.replaces ?? null,
  });
  const sender = (
    store: NoticeStore,
    installId: string,
    extra: { throughShare?: boolean; lastChangedBy?: string } = {},
  ) => ({
    notices: store,
    computer: { installId, label: `Computer ${installId}` },
    throughShare: extra.throughShare ?? false,
    lastChangedBy: async () => extra.lastChangedBy ?? null,
    onError: vi.fn(),
  });
  const refOf = (row: Pick<NoticeRef, "store" | "noticeId">) => ({
    store: row.store,
    noticeId: row.noticeId,
  });
  const failedIn = async (each: Computer) =>
    (await each.store.list()).notices.filter((row) => row.kind === "automation-failed");

  it("sends a copy again when the connection drops, and never runs a notice someone else sent", async () => {
    const server = await relay();
    await createShare(server.handler, "owner", WORKSPACE, {
      paths: ["trip"],
      recipientUserId: "ana",
    });
    const owner = await computer(account(server, "owner"), { installId: "install-a" });
    const ana = await computer(account(server, "ana"), { installId: "install-a" });
    server.online = false;
    await expect(
      sendFailureNotices(
        sender(owner.store, "install-a"),
        WORKSPACE,
        report(1, { startedBy: "ana" }),
      ),
    ).rejects.toBeInstanceOf(TypeError);
    server.online = true;
    await sendFailureNotices(
      sender(owner.store, "install-a"),
      WORKSPACE,
      report(1, { startedBy: "ana" }),
    );
    await owner.store.sync();
    expect(await failedIn(owner)).toHaveLength(1);

    await owner.store.postNotice({
      workspaceId: WORKSPACE,
      noticeId: "automation-failed:crafted",
      kind: "automation-failed",
      title: "Stamp failed",
      body: "",
      target: { automation: AUTOMATION, path: "trip/tasks/automations.yaml", run: "atc_1" },
      recipientUserId: "ana",
    });
    await ana.store.sync();
    const crafted = (await ana.store.list()).notices.find((row) =>
      row.noticeId.endsWith("automation-failed:crafted"),
    )!;
    expect(crafted.postedHere).toBe(false);
    const retry = vi.fn();
    await expect(
      retryFromFailureNotice(
        { notices: ana.store, retry },
        { notice: refOf(crafted), account: ana.signedIn!.key, startOver: false },
      ),
    ).resolves.toEqual({ status: "refused", reason: RETRY_ELSEWHERE });
    expect(retry).not.toHaveBeenCalled();
    const own = vi.fn(async () => ({ status: "queued" as const, press: false }));
    for (const holds of [true, false]) {
      await expect(
        retryAutomationRun(
          {
            notices: ana.store,
            installId: "install-c",
            holds: async () => holds,
            recovery: async () => null,
            retry: own,
          },
          { workspaceId: WORKSPACE, automationId: AUTOMATION, claimId: "atc_1", startOver: false },
        ),
      ).resolves.toEqual({ status: "queued", press: false });
    }
    expect(own).toHaveBeenCalledTimes(2);
  });

  describe("History of an automation", () => {
    it("names a person by email only to the owner, who shared with it", () => {
      const names = {
        ownerUserId: "owner",
        ownerName: "Ice",
        emailOf: (userId: string) => `${userId}@dohc.test`,
      };
      expect(
        switcherNameFor({
          ...names,
          switchedOffBy: { kind: "person", userId: "ana" },
          recipient: "owner",
        }),
      ).toBe("ana@dohc.test");
      expect(
        switcherNameFor({
          ...names,
          switchedOffBy: { kind: "person", userId: "ana" },
          recipient: "ben",
        }),
      ).toBe("Someone");
      expect(
        switcherNameFor({
          ...names,
          switchedOffBy: { kind: "person", userId: "owner" },
          recipient: "ben",
        }),
      ).toBe("Ice");
      expect(
        switcherNameFor({ ...names, switchedOffBy: { kind: "link" }, recipient: "owner" }),
      ).toBe("Someone with an Edit link");
    });
  });
});

describe("the relay hands an agent wake to one owner computer", () => {
  const wake = {
    automationId: "collection:Tasks#ask",
    name: "Ask",
    depth: 2,
    body: "Check the task. ".repeat(100),
  };
  const postWake = (server: Relay) =>
    server.storage.postAutomationWake({
      workspaceId: WORKSPACE,
      ownerUserId: "owner",
      claimId: "claim",
      keySeed: "hash",
      effectId: "claim/hash/0/wake",
      startedAtMs: clock,
      wake,
      senderLabel: "Ice",
      nowMs: clock,
    }).noticeId;

  it("keeps the full payload in main, executes on one computer, and never exposes it through the UI list", async () => {
    const server = await relay();
    const id = postWake(server);
    const laptop = await computer(account(server, "owner"), { installId: "laptop" });
    const desktop = await computer(account(server, "owner"), { installId: "desktop" });
    await Promise.all([laptop.store.sync(), desktop.store.sync()]);
    expect(await laptop.store.pendingAutomationWakes()).toEqual([
      {
        account: laptop.signedIn!.key,
        noticeId: id,
        workspaceId: WORKSPACE,
        wake,
      },
    ]);
    expect((await laptop.store.list()).notices[0]).not.toHaveProperty("wake");
    const ran: string[] = [];
    const errors: unknown[] = [];
    const consumer = (c: Computer, name: string) =>
      createAutomationWakeConsumer({
        intents: createAutomationWakeIntents(join(c.directory, "wakes.json")),
        pending: () => c.store.pendingAutomationWakes(),
        ready: async (intent) => c.signedIn?.key === intent.account,
        enabled: async () => true,
        enabledIfOpen: async () => true,
        dismiss: (intent) =>
          c.store.dismissFirst({ store: "account", noticeId: intent.noticeId }, intent.account),
        wake: async (_intent, message) => {
          expect(message.automation.depth).toBe(2);
          expect(message.body).toBe(wake.body);
          ran.push(name);
        },
        onError: (error) => errors.push(error),
      });
    await Promise.all([consumer(laptop, "laptop").resume(), consumer(desktop, "desktop").resume()]);
    expect(errors).toEqual([]);
    expect(ran).toHaveLength(1);
    await Promise.all([laptop.store.sync(), desktop.store.sync()]);
    expect(await laptop.store.pendingAutomationWakes()).toEqual([]);
    expect(await desktop.store.pendingAutomationWakes()).toEqual([]);
  });

  it("removes a saved intent after ownership changes without retrying or waking", async () => {
    const server = await relay();
    postWake(server);
    const laptop = await computer(account(server, "owner"));
    await laptop.store.sync();
    const [intent] = await laptop.store.pendingAutomationWakes();
    const intents = createAutomationWakeIntents(join(laptop.directory, "wakes.json"));
    await intents.save({ ...intent!, claimed: false });
    const db = inspectDatabase(storagePath(server.storage));
    try {
      db.prepare(
        "UPDATE sync_relay_workspaces SET owner_user_id = 'other' WHERE workspace_id = ?",
      ).run(WORKSPACE);
    } finally {
      db.close();
    }
    const errors: unknown[] = [];
    let wakes = 0;
    const consumer = createAutomationWakeConsumer({
      intents,
      pending: () => laptop.store.pendingAutomationWakes(),
      ready: async () => true,
      enabled: async () => true,
      enabledIfOpen: async () => true,
      dismiss: (row) =>
        laptop.store.dismissFirst({ store: "account", noticeId: row.noticeId }, row.account),
      wake: async () => {
        wakes++;
      },
      onError: (error) => errors.push(error),
    });
    await consumer.resume();
    await consumer.resume();
    expect(await intents.list()).toEqual([]);
    expect(await laptop.store.pendingAutomationWakes()).toEqual([]);
    expect(wakes).toBe(0);
    expect(errors).toEqual([]);
  });

  it("does not offer a wake through a share view, another account, or a stale session", async () => {
    const server = await relay();
    postWake(server);
    const laptop = await computer(account(server, "owner"));
    await laptop.store.sync();
    laptop.reach.set(WORKSPACE, { shareId: "share-view" });
    expect(await laptop.store.pendingAutomationWakes()).toEqual([]);
    laptop.reach.set(WORKSPACE, { workspaceId: WORKSPACE });
    switchTo(laptop, account(server, "ana"));
    await laptop.store.sync();
    expect(await laptop.store.pendingAutomationWakes()).toEqual([]);
    switchTo(laptop, account(server, "owner"));
    laptop.onReach = () => switchTo(laptop, account(server, "ana"));
    expect(await laptop.store.pendingAutomationWakes()).toEqual([]);
  });
});
