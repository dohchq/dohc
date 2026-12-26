import { open, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  claimWorkspace,
  closeTestStorages,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "@dohc/sync-relay/testing";
import type { SyncRelayHandler } from "@dohc/sync-relay";
import type { SyncRelayStorage } from "@dohc/sync-relay/storage";
import {
  NOTICE_DISMISSED_RETENTION_MS,
  NOTICE_LIST_ROW_LIMIT,
  type NoticeReach,
} from "@dohc/workspace-contracts/relay";
import { agentNotices } from "./agentNotices";
import { switcherNameFor } from "../automations/automationNotices";
import {
  SHARE_CHAT_REFUSED,
  SHARE_CHAT_WITHHELD,
  SHARE_COMMENT_LEVEL_LOWERED,
} from "./settlementRefusal";
import {
  createAutomationWakeConsumer,
  createAutomationWakeIntents,
} from "../automations/automationWakeIntents";
import { createTestScratch } from "../workspaces/testTemp";
import { deferred } from "../testing/deferred";
import {
  createNoticeStore,
  type NoticeAccount,
  type NoticeStore,
  type PostNoticeInput,
} from "./noticeStore";

const REASON_SHA256 = "a".repeat(64);

afterEach(closeTestStorages);

describe("Notice save durability", () => {
  it("rejects a failed account temp sync, preserves the old file, and permits retry", async () => {
    const server = await relay();
    server.online = false;
    let fail = false;
    const error = new Error("sync failed");
    const close = vi.fn();
    const laptop = await computer(account(server, "ana"), {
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
      (await computer(laptop.signedIn, { directory: laptop.directory }).then((c) => c.store.list()))
        .notices,
    ).toHaveLength(2);
  });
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
  it("drops a late pull after the account changes without starting a pass for another account", async () => {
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
    switchTo(recipient, account(server, "ben"));
    response.resolve(Response.json({}));
    await syncing;
    expect(recipient.changes).toBe(changes);
    expect((await recipient.store.list()).notices).toEqual([]);
    switchTo(recipient, signedIn);
    expect((await recipient.store.list()).notices).toEqual([]);
  });
});

describe("notices on one person's computers", () => {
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

it("sends how an agent's run ended with its notice, after a restart too, and keeps it out of this computer's list", async () => {
  const server = await relay();
  const runResult = { outcome: "finished", askedBy: "owner" } as const;
  const laptop = await computer(account(server, "owner"));
  server.online = false;
  await laptop.store.postNotice(notice({ runResult }));
  const restarted = await computer(laptop.signedIn, { directory: laptop.directory });
  server.online = true;
  await restarted.store.sync();
  const { notices } = server.storage.readNoticeChanges({
    recipientUserId: "owner",
    cursor: null,
    limit: 10,
    nowMs: clock,
  });
  expect(notices.map((row) => row.runResult)).toEqual([runResult]);
  expect((await restarted.store.list()).notices[0]).not.toHaveProperty("runResult");
});

it("keeps every unsent notice and mark when a newer dohc saved a result this one doesn't know", async () => {
  const server = await relay();
  const laptop = await computer(account(server, "owner"));
  server.online = false;
  const runResult = { outcome: "finished", askedBy: "owner" } as const;
  await laptop.store.postNotice(notice({ runResult }));
  await laptop.store.postNotice(notice({ noticeId: "agent-run:2", runResult }));
  await laptop.store.sync();
  const name = (await readdir(laptop.directory)).find((entry) => entry.startsWith("account-"))!;
  const file = join(laptop.directory, name);
  await writeFile(file, (await readFile(file, "utf8")).replace('"finished"', '"ascended"'));

  const older = await computer(laptop.signedIn, { directory: laptop.directory });
  server.online = true;
  await older.store.sync();
  expect(await readdir(laptop.directory)).toEqual([name]);
  const { notices } = server.storage.readNoticeChanges({
    recipientUserId: "owner",
    cursor: null,
    limit: 10,
    nowMs: clock,
  });
  expect(notices.map((row) => [row.noticeId, row.runResult])).toEqual([
    ["agent-run:1", undefined],
    ["agent-run:2", runResult],
  ]);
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

it.each(["plan.md", "plan.excalidraw"])("reports pending saves for %s", async (file) => {
  const local = { obligationOrder: 7, checkpointSha256: REASON_SHA256, headSha256: null };
  const refusal = (noticeId: string, reason: string, path: string) => ({
    noticeId,
    originId: null,
    originSeq: null,
    refusalCoordinates: [local],
    reason,
    document: {
      versionId: "main",
      path,
      objectId: `o-${noticeId}`,
      lineageClaimId: "l",
      conflictId: null,
    },
  });
  let notices = [
    refusal("pending", "markdown-save-pending", `notes/${file}`),
    refusal("held", "markdown-write-held", "notes/held.md"),
    refusal("other", "Review this file", "notes/other.md"),
  ];
  const dismissRefusal = vi.fn(async (_: string, noticeId: string) => {
    notices = notices.filter((row) => row.noticeId !== noticeId);
  });
  const { store } = await computer(null, {
    refusalNotices: async () => [{ workspaceId: WORKSPACE, notices }],
    dismissRefusal,
  });
  const byId = new Map((await store.list()).notices.map((row) => [row.noticeId, row]));
  expect(byId.get("pending")).toMatchObject({
    kind: "sync-refusal",
    title: `Edits not saved to ${file}`,
    body: "The file still needs saving. dohc kept your edits. Open it to save them.",
    target: { path: `notes/${file}` },
  });
  expect(byId.get("pending")!.detail!.split("\n")[0]).toBe("markdown-save-pending");
  expect(byId.get("held")).toMatchObject({
    kind: "markdown-write-held",
    title: "Held a change to held.md",
    body: "Saving it might also change parts dohc cannot show.",
  });
  expect(byId.get("other")!.body).toContain("Review the file, then try sync again.");
  await store.mark([byId.get("pending")!], "dismissed", null);
  expect(dismissRefusal).toHaveBeenCalledWith(WORKSPACE, "pending", [local]);
  expect((await store.list()).notices.map((row) => row.noticeId).sort()).toEqual(["held", "other"]);
});

it("says a received canvas's comment was not sent once the share went to View", async () => {
  const coordinate = { originId: "view-origin", originSeq: 4, reasonSha256: REASON_SHA256 };
  const chat = (noticeId: string, reason: string) => ({
    noticeId,
    originId: "view-origin",
    originSeq: 4,
    refusalCoordinates: [coordinate],
    reason,
    document: null,
  });
  const { store } = await computer(null, {
    refusalNotices: async () => [
      {
        workspaceId: WORKSPACE,
        notices: [
          chat("lowered", SHARE_COMMENT_LEVEL_LOWERED),
          chat("refused", SHARE_CHAT_REFUSED),
          chat("withheld", SHARE_CHAT_WITHHELD),
        ],
      },
    ],
  });
  const byId = new Map((await store.list()).notices.map((row) => [row.noticeId, row]));
  expect(byId.get("lowered")).toMatchObject({
    kind: "sync-refusal",
    title: "Your comment was not sent",
    body: "The owner changed this share to View before your comment reached them. dohc kept it beside the file. Ask the owner for Comment access, then comment again.",
  });
  expect(byId.get("refused")).toMatchObject({
    title: "The server did not accept a chat message",
  });
  // A Room post set aside once the Room was read-only for this person.
  expect(byId.get("withheld")).toMatchObject({
    kind: "sync-refusal",
    title: "Your Room message was not sent",
    body: "The Room wasn't taking your posts when dohc tried to send it. dohc kept it on this device and won't send it.",
  });
  // A chat message names no file to look for.
  expect(byId.get("withheld")!.detail).not.toContain("Object:");
});

it("keeps pending reads and withdrawals when an older server requires local Notices", async () => {
  const server = await relay();
  server.online = false;
  const c = await computer(account(server, "owner"));
  await c.store.postNotice(notice({ noticeId: "taken-back" }));
  await c.store.sync();
  await c.store.withdraw("taken-back");
  await c.store.postNotice(notice({ noticeId: "read" }));
  await c.store.mark([{ store: "account", noticeId: "read" }], "read", c.signedIn!.key);
  await c.store.sync();
  server.outdated = true;
  server.online = true;
  await c.store.sync();
  const reopened = await computer(c.signedIn, { directory: c.directory });
  const rows = (await reopened.store.list()).notices.filter((row) => row.kind === "agent-run");
  expect(rows).toMatchObject([{ store: "local", noticeId: "read", readAtMs: clock }]);
});

it("rejects a refusal dismissal without shown coordinates without hiding earlier rows", async () => {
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
  await first.store.postNotice(notice());
  const rows = (await first.store.list()).notices;
  await expect(
    first.store.mark(
      rows.map((row) => ({ ...row, refusalCoordinates: [] })),
      "dismissed",
      null,
    ),
  ).rejects.toThrow("dohc could not dismiss this Notice. Try again.");
  expect(dismissRefusal).not.toHaveBeenCalled();
  expect((await first.store.list()).notices).toEqual(rows);
});

describe("automation notices reach the people involved", () => {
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

  it.each(
    ["during", "after"].flatMap((timing) =>
      [
        "pending",
        "other",
        "here",
        "other-evicted",
        "here-evicted",
        "other-expired",
        "here-expired",
      ].map((winner) => ({ timing, winner })),
    ),
  )(
    "handles relay refresh $timing the first drain when an older desktop stripped the wake origin (winner $winner)",
    async ({ timing, winner }) => {
      const server = await relay();
      const noticeId = postWake(server);
      const laptop = await computer(account(server, "owner"));
      await laptop.store.sync();
      const file = join(
        laptop.directory,
        (await readdir(laptop.directory)).find((name) => name.endsWith(".json"))!,
      );
      const cached = JSON.parse(await readFile(file, "utf8"));
      delete cached.rows[0].ownerStarted;
      cached.rows[0].wake.body = "Old cached text";
      await writeFile(file, JSON.stringify(cached));
      if (winner !== "pending") {
        // The upgrading computer still has an unclaimed intent if the
        // dismissal response was lost, even when it won the relay claim.
        const claimant = await computer(laptop.signedIn, {
          installId: winner.startsWith("here") ? "install-a" : "other",
        });
        expect(
          await claimant.store.dismissFirst({ store: "account", noticeId }, claimant.signedIn!.key),
        ).toBe("first");
        if (winner.endsWith("-expired")) clock += NOTICE_DISMISSED_RETENTION_MS;
        if (winner.endsWith("-evicted")) {
          const listed = () =>
            server.storage
              .readNoticeChanges({
                recipientUserId: "owner",
                cursor: null,
                limit: 10,
                nowMs: clock,
              })
              .notices.some((row) => row.noticeId === noticeId);
          for (let i = 0; i < NOTICE_LIST_ROW_LIMIT; i++) {
            if (i === NOTICE_LIST_ROW_LIMIT - 1) expect(listed()).toBe(true);
            server.storage.postNotice({
              noticeId: `fill-${i}`,
              recipientUserId: "owner",
              reach: { workspaceId: WORKSPACE },
              kind: "mention",
              title: "Update",
              body: "",
              target: {},
              originInstallId: "install-a",
              senderUserId: "owner",
              senderLabel: "Ice",
              nowMs: clock + i + 1,
            });
          }
          expect(listed()).toBe(false);
        }
      }
      const reopened = await computer(laptop.signedIn, { directory: laptop.directory });
      expect(await reopened.store.pendingAutomationWakes()).toEqual([]);
      const intents = createAutomationWakeIntents(join(reopened.directory, "wakes.json"));
      await intents.save({
        account: reopened.signedIn!.key,
        workspaceId: WORKSPACE,
        noticeId,
        wake: cached.rows[0].wake,
        claimed: false,
      });
      const delivered: string[] = [];
      let refresh = timing === "during";
      const consumer = createAutomationWakeConsumer({
        intents,
        pending: async () => {
          const pending = await reopened.store.pendingAutomationWakes();
          if (refresh) {
            refresh = false;
            await reopened.store.sync();
          }
          return pending;
        },
        skipped: reopened.store.skipAutomationWake,
        ready: async () => true,
        enabled: async () => true,
        enabledIfOpen: async () => true,
        dismiss: (intent) =>
          reopened.store.dismissFirst({ store: "account", noticeId }, intent.account),
        wake: async (_, message) => {
          delivered.push(message.body);
        },
        onError: (error) => {
          throw error;
        },
      });
      let drain: Promise<void> | undefined;
      reopened.onChanged = () => {
        drain = consumer.resume();
      };
      await consumer.resume();
      if (timing === "after") await reopened.store.sync();
      await drain;
      expect(delivered).toEqual(winner === "pending" ? [wake.body] : []);
      expect(
        (await reopened.store.list()).notices.filter((row) => !row.noticeId.startsWith("fill-")),
      ).toEqual(
        winner.startsWith("here")
          ? [expect.objectContaining({ store: "local", body: expect.stringContaining("verify") })]
          : [],
      );
      expect(await intents.list()).toEqual([]);
    },
  );

  it("keeps the full payload in main, executes on one computer, and never exposes it through the UI list", async () => {
    const server = await relay();
    const id = postWake(server);
    const laptop = await computer(account(server, "owner"), { installId: "laptop" });
    const desktop = await computer(account(server, "owner"), { installId: "desktop" });
    await Promise.all([laptop.store.sync(), desktop.store.sync()]);
    expect(await laptop.store.pendingAutomationWakes()).toEqual([
      {
        account: laptop.signedIn!.key,
        ownerStarted: true,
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
        skipped: async () => {
          throw new Error("Unexpected skip");
        },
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

describe("an app that waits for a person", () => {
  const asks = (words: string, request = words) => ({ words, request });
  const opened = async (directory: string) => {
    const changed = vi.fn();
    const store = createNoticeStore({
      directory,
      session: async () => null,
      installId: () => "install-laptop",
      onChanged: changed,
    });
    return { store, changed, rows: async () => (await store.list()).notices };
  };

  it("keeps one row for each app and workspace, new only when it asks for something else", async () => {
    const directory = await createTestScratch("app-waits-");
    const { store, changed, rows } = await opened(directory);
    expect(await store.setAppWaits("w", "apps/board", asks("It asks to use Stock."))).toBe(true);
    const [first] = await rows();
    expect(first).toMatchObject({
      store: "local",
      kind: "app-waits",
      workspaceId: "w",
      title: "board waits for you",
      body: "It asks to use Stock.",
      target: { path: "apps/board" },
      readAtMs: null,
    });
    for (let i = 0; i < 10; i++)
      expect(await store.setAppWaits("w", "apps/board", asks("It asks to use Stock."))).toBe(false);
    expect(await rows()).toEqual([first]);
    expect(changed).toHaveBeenCalledOnce();
    await store.setAppWaits("w", "apps/other", asks("It asks to use Stock."));
    await store.setAppWaits("v", "apps/board", asks("It asks to use Stock."));
    expect(await rows()).toHaveLength(3);
    await store.setAppWaits("w", "apps/board", asks("It asks to use Prices."));
    const next = (await rows()).find(
      (row) => row.workspaceId === "w" && row.target?.path === "apps/board",
    )!;
    expect(next).toMatchObject({ body: "It asks to use Prices.", readAtMs: null });
    expect(next.noticeId).not.toBe(first!.noticeId);
    await store.setAppWaits("w", "apps/board", null);
    expect(await rows()).toHaveLength(2);
  });

  it("survives a restart as it was, and a dismissed request stays dismissed until it is settled", async () => {
    const directory = await createTestScratch("app-waits-");
    const before = await opened(directory);
    await before.store.setAppWaits("w", "board", asks("It asks to use Stock."));
    const [row] = await before.rows();
    await before.store.mark([row!], "read", null);
    const { store, rows } = await opened(directory);
    expect(await rows()).toEqual([{ ...row, readAtMs: expect.any(Number) }]);
    await store.mark([row!], "dismissed", null);
    await store.setAppWaits("w", "board", asks("It asks to use Stock."));
    expect(await rows()).toEqual([]);
    await store.setAppWaits("w", "board", null);
    await store.setAppWaits("w", "board", asks("It asks to use Stock."));
    expect(await rows()).toHaveLength(1);
  });

  it("holds names of any length", async () => {
    const { store, rows } = await opened(await createTestScratch("app-waits-"));
    await store.setAppWaits(
      "w",
      `apps/${"n".repeat(300)}`,
      asks(`It asks to use ${"L".repeat(900)}.`),
    );
    const [row] = await rows();
    expect(row!.title.length).toBeLessThanOrEqual(120);
    expect(row!.body.length).toBeLessThanOrEqual(500);
  });

  it("never saves a row it couldn't read back, which would cost the whole list", async () => {
    const directory = await createTestScratch("app-waits-");
    const before = await opened(directory);
    await before.store.setAppWaits("w", "board", asks("It asks to use Stock."));
    for (const appRoot of [" Board", `${"\u6f22".repeat(60)}/`.repeat(12) + "x"])
      expect(await before.store.setAppWaits("w", appRoot, asks("It asks to use Stock."))).toBe(
        false,
      );
    const { rows } = await opened(directory);
    expect((await rows()).map(({ title }) => title)).toEqual(["board waits for you"]);
  });

  it("tells apart requests that read the same, and leaves agents out", async () => {
    const { store, rows } = await opened(await createTestScratch("app-waits-"));
    await store.setAppWaits("w", "board", asks("It asks to use Stock.", "read"));
    await store.mark(await rows(), "dismissed", null);
    await store.setAppWaits("w", "board", asks("It asks to use Stock.", "read"));
    expect(await rows()).toEqual([]);
    await store.setAppWaits("w", "board", asks("It asks to use Stock.", "edit"));
    expect(await rows()).toHaveLength(1);
    const home = {
      workspaceId: "w",
      rootPath: "/w",
      kind: "personal",
      mode: "local-first",
    } as const;
    expect(agentNotices(await rows(), [home], "w")).toEqual([]);
  });
});
