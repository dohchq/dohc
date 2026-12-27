// @vitest-environment jsdom
import { confirmWords } from "@dohc/interface-words/confirmations";
import { documentWords } from "@dohc/interface-words/documents";
import { act, createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceData } from "../server/workspaceData";
import { addOpenPage } from "./openPages";
import { facts, liveServer, pageSide, ready } from "./liveFixtures";
import { createPageLive, holdsForMutation } from "./pageLive";
import { useVersionRestore } from "./useVersionRestore";

interface Toast {
  readonly tone: string;
  readonly title: string;
  readonly body?: string;
  readonly holdsUndo?: boolean;
  readonly action?: { readonly label: string; readonly onPress: () => void };
}
const world = vi.hoisted(() => ({
  toasts: [] as unknown[],
  sent: [] as Record<string, unknown>[],
  answers: [] as unknown[],
  log: [] as string[],
  signIn: null as unknown,
}));
vi.mock("../account/AccountProvider", () => ({ useSignIn: () => world.signIn }));
const show = (toast: unknown) => void world.toasts.push(toast);
vi.mock("../notices/Toast", () => ({ useShowToast: () => show }));
const problemText = () => "No connection.";
vi.mock("../workspace/useView", () => ({ useProblemText: () => problemText }));

const path = "notes/plan.md";
const version = {
  path,
  objectId: "object",
  momentId: "older",
  expectedHeadMomentId: "head",
  requestId: "restore-request",
  savedAtMs: 1,
};
const restoredAnswer = { ok: true, path, objectId: "object", restoredMomentId: "restored" };
const refused = (refusal: string) => ({ ok: false, refusal, reason: "Refused." });
const data = {
  workspaceId: "trip",
  isOpen: () => true,
  invalidate: () => world.log.push("read again"),
  refresh: async () => {
    world.log.push("refresh page");
  },
} as unknown as WorkspaceData;

const lastToast = () => world.toasts.at(-1) as Toast;
const pressToast = () =>
  act(async () => {
    lastToast().action!.onPress();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

let restore: ReturnType<typeof useVersionRestore>;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  world.toasts = [];
  world.sent = [];
  world.answers = [];
  world.log = [];
  world.signIn = {
    isCurrent: () => true,
    client: {
      async send(_method: string, _path: string, read: (body: unknown) => unknown, body: object) {
        world.log.push("change");
        world.sent.push(body as Record<string, unknown>);
        const answer = world.answers.shift();
        if (answer instanceof Error) throw answer;
        return read({ ok: true, result: answer });
      },
    },
  };
  function Probe() {
    restore = useVersionRestore();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(h(Probe)));
  return () => act(() => root.unmount());
});

it("restores a version, and Undo asks for the text from just before it, only while nothing is newer", async () => {
  world.answers = [restoredAnswer, { ...restoredAnswer, restoredMomentId: "undone" }];
  expect(await restore(data, version)).toEqual({ kind: "restored" });
  expect(world.sent[0]).toEqual({
    path,
    objectId: "object",
    momentId: "older",
    expectedHeadMomentId: "head",
    requestId: "restore-request",
  });
  expect(lastToast()).toMatchObject({
    tone: "success",
    holdsUndo: true,
    action: { label: confirmWords.undo },
  });
  await pressToast();
  expect(world.sent[1]).toMatchObject({
    momentId: "restored",
    expectedHeadMomentId: "restored",
  });
  expect(world.sent[1]!.requestId).not.toBe("restore-request");
  expect(lastToast()).toMatchObject({
    tone: "success",
    title: confirmWords.restoredFile("plan.md"),
  });
  expect(lastToast().action).toBeUndefined();
});

it("says nothing was undone when someone edited the page after the restore", async () => {
  world.answers = [restoredAnswer, refused("stale-object")];
  await restore(data, version);
  await pressToast();
  expect(lastToast()).toMatchObject({
    tone: "failure",
    title: documentWords.couldntUndoRestore,
    body: documentWords.undoRestoreChanged,
  });
  expect(lastToast().action).toBeUndefined();
});

it.each(["restore", "undo"])(
  "refreshes an open page when a %s was written but did not sync",
  async (action) => {
    if (action === "undo") {
      world.answers = [restoredAnswer];
      await restore(data, version);
    }
    const leave = openPage("warm");
    try {
      world.answers = [refused("restore-refused")];
      world.log = [];
      if (action === "undo") {
        await pressToast();
        expect(lastToast()).toMatchObject({ tone: "failure", body: documentWords.restoreRefused });
        expect(lastToast().action).toBeUndefined();
        expect(lastToast().holdsUndo).toBeUndefined();
      } else {
        expect(await restore(data, version)).toEqual({
          kind: "failed",
          text: documentWords.restoreRefused,
          retry: false,
        });
        expect(world.toasts).toEqual([]);
      }
      expect(world.log).toEqual([
        "close warm",
        "change",
        "read again",
        "read again",
        "refresh page",
        "reopen warm",
      ]);
    } finally {
      leave();
    }
  },
);

it("tries an Undo again with the same request while the page is open elsewhere", async () => {
  world.answers = [restoredAnswer, refused("live-active"), restoredAnswer];
  await restore(data, version);
  await pressToast();
  expect(lastToast()).toMatchObject({
    tone: "failure",
    body: documentWords.refusedLiveActive,
  });
  await pressToast();
  expect(world.sent[2]).toEqual(world.sent[1]);
  expect(lastToast().tone).toBe("success");
});

it("says why a version can't come back, and offers nothing to undo", async () => {
  world.answers = [
    refused("stale-object"),
    refused("live-shared"),
    refused("restore-unavailable"),
    refused("live-mismatch"),
    refused("conflicted"),
  ];
  expect(await restore(data, version)).toEqual({ kind: "changed" });
  expect(await restore(data, version)).toEqual({
    kind: "failed",
    text: documentWords.refusedLiveShared,
    retry: false,
  });
  expect(await restore(data, version)).toMatchObject({ text: documentWords.versionUnavailable });
  for (const text of [documentWords.refusedLiveMismatch, documentWords.refusedConflicted])
    expect(await restore(data, version)).toEqual({ kind: "failed", text, retry: false });
  expect(world.toasts).toEqual([]);
});

const openPage = (name: string, unsent = false, workspaceId = "trip") =>
  addOpenPage({
    workspaceId,
    path,
    guardUnsent: () => unsent,
    close: async () => {
      world.log.push(`close ${name}`);
      return true;
    },
    reopen: () => world.log.push(`reopen ${name}`),
  });

it("closes every screen on the page first, and reopens them after it is read again or refused", async () => {
  const leave = [openPage("one"), openPage("two"), openPage("elsewhere", false, "other")];
  try {
    world.answers = [restoredAnswer, refused("live-active")];
    await restore(data, version);
    expect(world.log).toEqual([
      "close one",
      "close two",
      "change",
      "read again",
      "read again",
      "refresh page",
      "reopen one",
      "reopen two",
    ]);
    world.log = [];
    await restore(data, version);
    expect(world.log).toEqual(["close one", "close two", "change", "reopen one", "reopen two"]);
  } finally {
    for (const one of leave) one();
  }
});

it.each([true, false])(
  "keeps Undo while waiting for the editor's final report (unsent edits: %s)",
  async (dirty) => {
    world.answers = [restoredAnswer, refused("stale-object")];
    await restore(data, version);
    const server = liveServer(ready(), ready());
    const live = createPageLive({
      workspaceId: "ws-1",
      accountId: "owner",
      path,
      client: server.client,
      post: () => {},
    });
    const page = pageSide(live);
    live.start();
    await vi.waitFor(() => expect(server.sockets).toHaveLength(1));
    server.latest().open();
    page(1)({ type: "state", facts: facts("live") });
    server.latest().close();
    const leave = addOpenPage({
      workspaceId: "trip",
      path,
      guardUnsent: () => holdsForMutation(live.state()),
      close: async () => {
        world.log.push("close");
        return true;
      },
      reopen: () => world.log.push("reopen"),
    });
    try {
      world.log = [];
      await pressToast();
      expect(world.sent).toHaveLength(1);
      expect(world.log).toEqual([]);
      expect(lastToast()).toMatchObject({ holdsUndo: true, action: { label: confirmWords.undo } });
      live.retry();
      await vi.waitFor(() => expect(server.sockets).toHaveLength(2));
      server.latest().open();
      page(1)({ type: "state", facts: facts("disconnected") });
      await pressToast();
      expect(world.log).toEqual([]);
      expect(world.sent).toHaveLength(1);
      expect(lastToast().holdsUndo).toBe(true);
      page(2)({ type: "state", facts: facts("live", dirty ? 1 : 0) });
      await pressToast();
      if (dirty) {
        expect(world.log).toEqual([]);
        expect(world.sent).toHaveLength(1);
        expect(lastToast()).toMatchObject({
          holdsUndo: true,
          action: { label: confirmWords.undo },
        });
        page(2)({ type: "state", facts: facts("live") });
        await pressToast();
      }
      expect(world.log).toEqual(["close", "change", "reopen"]);
      expect(world.sent).toHaveLength(2);
      expect(lastToast()).toMatchObject({ body: documentWords.undoRestoreChanged });
    } finally {
      leave();
      await live.end();
    }
  },
);

it.each(["success", "refused", "lost"])(
  "waits for a fresh read before reopening after a %s reply",
  async (reply) => {
    const leave = openPage("warm");
    let release!: () => void;
    const read = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refresh = vi.fn(() => read);
    const active = { ...data, refresh };
    try {
      world.answers = [
        reply === "success"
          ? restoredAnswer
          : reply === "lost"
            ? new Error("lost")
            : refused("restore-refused"),
      ];
      const result = restore(active, version);
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ id: `page:${path}` }), {
        invalidate: true,
      });
      expect(world.log).not.toContain("reopen warm");
      release();
      expect(await result).toMatchObject({ kind: reply === "success" ? "restored" : "failed" });
      expect(world.log.at(-1)).toBe("reopen warm");
    } finally {
      release();
      leave();
    }
  },
);

it.each(["dirty", "timeout", "clean"])(
  "waits for connected typing on every screen before Undo (%s)",
  async (answer) => {
    world.answers = [restoredAnswer, restoredAnswer];
    await restore(data, version);
    const server = liveServer(ready(), ready());
    const live = createPageLive({
      workspaceId: "ws-1",
      accountId: "owner",
      path,
      client: server.client,
      post: () => {},
    });
    const first = pageSide(live)(1);
    live.start();
    await vi.waitFor(() => expect(server.sockets).toHaveLength(1));
    server.latest().open();
    first({ type: "state", facts: facts("live") });
    const leave = openPage("other");
    const remove = addOpenPage({
      workspaceId: "trip",
      path,
      guardUnsent: () => holdsForMutation(live.state()),
      close: live.stopEditing,
      reopen: () => world.log.push("reopen live"),
    });
    try {
      vi.useFakeTimers();
      world.log = [];
      lastToast().action!.onPress();
      expect(server.latest().closed).toBe(true);
      live.retry();
      await vi.advanceTimersByTimeAsync(1);
      expect(server.sockets).toHaveLength(1);
      expect(world.sent).toHaveLength(1);
      if (answer === "timeout") await vi.advanceTimersByTimeAsync(2_000);
      else {
        first({ type: "state", facts: facts("live", answer === "dirty" ? 1 : 0) });
        await vi.advanceTimersByTimeAsync(1);
        expect(world.sent).toHaveLength(1);
        first({ type: "state", facts: facts("disconnected", answer === "dirty" ? 1 : 0) });
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(world.log.slice(-2)).toEqual(["reopen other", "reopen live"]);
      if (answer === "clean") {
        expect(world.sent).toHaveLength(2);
        expect(lastToast().tone).toBe("success");
      } else {
        expect(world.sent).toHaveLength(1);
        expect(lastToast()).toMatchObject({
          holdsUndo: true,
          action: { label: confirmWords.undo },
        });
        if (answer === "timeout") first({ type: "state", facts: facts("disconnected", 1) });
        expect(live.state().unsent).toBe(true);
        live.retry();
        await vi.waitFor(() => expect(server.sockets).toHaveLength(2));
      }
    } finally {
      vi.useRealTimers();
      leave();
      remove();
      await live.end();
    }
  },
);

it("changes nothing while the page holds edits the server hasn't confirmed, and offers Undo again", async () => {
  world.answers = [restoredAnswer];
  await restore(data, version);
  const leave = openPage("typing", true);
  try {
    world.log = [];
    await pressToast();
    expect(world.log).toEqual([]);
    expect(lastToast()).toMatchObject({ holdsUndo: true, action: { label: confirmWords.undo } });
    expect(await restore(data, version)).toEqual({ kind: "unsent" });
    expect(world.sent).toHaveLength(1);
  } finally {
    leave();
  }
});
