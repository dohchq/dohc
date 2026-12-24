import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ShareUnavailableError } from "@dohc/workspace-contracts/relay";
import { sharedViewAccessOperations } from "./bridgeContract";
import { requireShareViewProposalScope } from "../workspaces/shareProposals";
import { relayApiFetch } from "../workspaces/sharedChannels";
import { fetchShareViewInfo } from "../workspaces/shareViewInfo";
import { workspaceSummaryFor } from "../workspaces/workspaceSummaryProjection";
import { buildShareCode } from "../workspaces/syncCode";
import { ipcErrorMessage } from "../renderer/ipcError";
import { personalAppsAllowed } from "../workspaces/shareViewMarker";
import {
  createSharedViewsIpcHarness as harness,
  credentials,
  info,
  outcome,
} from "../testing/sharedViewsIpcHarness";

afterEach(() => vi.restoreAllMocks());

it.each(["background", "manual"] as const)(
  "binds the %s shared-view refresh before any service",
  async (trigger) => {
    const h = await harness();
    h.registry.set("other", {
      ...h.workspace,
      workspaceId: "other",
      rootPath: `${h.workspace.rootPath}-other`,
    });
    const payload = { workspaceId: "existing", trigger };
    await expect(
      h.invoke(sharedViewAccessOperations.refreshSharedView.channel, payload),
    ).resolves.toMatchObject({ ok: true });
    const services = [
      h.warm,
      h.registryRead,
      h.fetchInfo,
      h.probeLog,
      h.storeFor,
      h.reconcile,
      h.open,
      h.setView,
      h.notify,
    ];
    services.forEach((service) => service.mockClear());
    await expect(
      h.invoke(sharedViewAccessOperations.refreshSharedView.channel, {
        ...payload,
        workspaceId: "other",
      }),
    ).rejects.toThrow("window changed workspaces");
    services.forEach((service) => expect(service).not.toHaveBeenCalled());
  },
);

it("keeps whether the copy came from a share link, as the relay says on each refresh", async () => {
  const refresh = async (fromLink: boolean | undefined) => {
    const { fromLink: _unsaid, ...stated } = { ...info, fromLink };
    h.fetchInfo.mockResolvedValue(fromLink === undefined ? stated : { ...stated, fromLink });
    await h.invoke(sharedViewAccessOperations.refreshSharedView.channel, {
      workspaceId: "existing",
      trigger: "manual",
    });
    return h.workspace.shareView!.fromLink;
  };
  const opened = async (fromLink: boolean) => {
    const opening = await harness();
    opening.fetchInfo.mockResolvedValue({ ...info, fromLink });
    await opening.invoke(sharedViewAccessOperations.openSharedView.channel, opening.openPayload);
    return opening.setView.mock.calls.at(-1)![1] as { fromLink?: boolean };
  };
  // A person named on the share builds Personal apps as soon as it opens.
  const named = await opened(false);
  expect(named).toMatchObject({ fromLink: false });
  expect(personalAppsAllowed(named)).toBe(true);
  const linked = await opened(true);
  expect(linked).toMatchObject({ fromLink: true });
  expect(personalAppsAllowed(linked)).toBe(false);
  const h = await harness();
  expect(await refresh(true)).toBe(true);
  // A relay that doesn't say leaves the last answer.
  expect(await refresh(undefined)).toBe(true);
  // The owner named the person who opened the link.
  expect(await refresh(false)).toBe(false);
  expect(await refresh(undefined)).toBe(false);
});

describe("a received canvas's Room", () => {
  const payload = { workspaceId: "existing" };
  const room = {
    roomShareId: "room-share",
    fileShareId: "share",
    ownerWorkspaceId: "owner-home",
    channelWireId: "room-wire",
    granterUserId: "granter",
    recipientUserId: "recipient",
    access: "read-write" as const,
    grant: { grantId: "grant", generation: 3 },
  };

  it("tells the window only which Room it is and what this person may do in it", async () => {
    const h = await harness();
    h.readRoom.mockResolvedValue(room);
    expect(await h.invoke(sharedViewAccessOperations.sharedRoom.channel, payload)).toEqual({
      room: {
        roomShareId: "room-share",
        channelWireId: "room-wire",
        access: "read-write",
        recipientUserId: "recipient",
      },
    });
    expect(h.readRoom).toHaveBeenCalledWith("existing");
    expect(h.sendRoomPosts).not.toHaveBeenCalled();
  });

  it("sends this person's Room posts when they ask, and says why it couldn't", async () => {
    const h = await harness();
    await h.invoke(sharedViewAccessOperations.sendSharedRoomPosts.channel, payload);
    expect(h.sendRoomPosts).toHaveBeenCalledWith("existing", "send");
    h.sendRoomPosts.mockRejectedValueOnce(new Error("dohc can't reach the server"));
    await expect(
      h.invoke(sharedViewAccessOperations.sendSharedRoomPosts.channel, payload),
    ).rejects.toThrow("dohc can't reach the server");
    expect(h.readRoom).not.toHaveBeenCalled();
  });
});

describe("a pull that waits at the relay", () => {
  const payload = { workspaceId: "existing" };
  type Harness = Awaited<ReturnType<typeof harness>>;
  const pull = (h: Harness) =>
    h.invoke(sharedViewAccessOperations.refreshSharedView.channel, { ...payload, trigger: "held" });
  // As the relay parks a held read until news or the reader leaves.
  async function waiting() {
    const h = await harness();
    h.reconcile.mockImplementation(async (_lease, _target, _request, onPullCommitted) => {
      onPullCommitted?.({ cursor: 42, changes: [] });
      return { kind: "refresh", outcome: { ...outcome, changedPaths: 0, refusedOps: 0 } };
    });
    await pull(h);
    const parked: { shareId: string; hold?: number; signal: AbortSignal }[] = [];
    h.probeLog.mockImplementation(({ shareId, hold, signal }) => {
      if (!hold) return Promise.resolve({ unchanged: true });
      parked.push({ shareId, hold, signal: signal! });
      return new Promise((_, reject) =>
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }),
      );
    });
    return { h, parked };
  }

  it("also waits on the canvas's Room, and answers once a message there is pulled in", async () => {
    const { h, parked } = await waiting();
    const message = Promise.withResolvers<boolean>();
    h.followRoom.mockImplementationOnce(async (_workspaceId, wait) => {
      void wait("room-share", 7, () => undefined).catch(() => undefined);
      return await message.promise;
    });
    const pulled = pull(h);
    await vi.waitFor(() =>
      expect(parked.map(({ shareId }) => shareId).sort()).toEqual(["room-share", "share"]),
    );
    message.resolve(true);
    expect(await pulled).toMatchObject({ ok: true, status: "unchanged", held: true });
    expect(parked.every(({ signal }) => signal.aborted)).toBe(true);
  });

  it("keeps waiting when work outside the share moves the log, and next waits from there", async () => {
    const { h } = await waiting();
    const from: number[] = [];
    h.probeLog.mockImplementation(async ({ since, signal }) => {
      from.push(since);
      // A Room message moved the log to 44, and none of it is in this share.
      if (since < 44) return { unchanged: true, nextCursor: 44 };
      return await new Promise((_, reject) =>
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }),
      );
    });
    for (const expected of [
      [42, 44],
      [42, 44, 44],
    ]) {
      const pulled = pull(h);
      await vi.waitFor(() => expect(from).toEqual(expected));
      await h.invoke(sharedViewAccessOperations.endSharedViewWait.channel, payload);
      expect(await pulled).toMatchObject({ ok: true, held: true });
    }
  });

  const parkedUntil = (signal?: AbortSignal) =>
    new Promise<never>((_, reject) =>
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }),
    );

  it("ends when the server session changes", async () => {
    const { h, parked } = await waiting();
    const pulled = pull(h);
    await vi.waitFor(() => expect(parked).toHaveLength(1));
    h.cache.set({ ...credentials, token: "next" });
    expect(await pulled).toMatchObject({ ok: true, status: "unchanged", held: true });
    expect(parked[0]!.signal.aborted).toBe(true);
  });

  // The Room's wait as the sync runs it: news reads the Room.
  function room(h: Harness, since = 7) {
    const read = vi.fn();
    const at = { since };
    h.followRoom.mockImplementation(async (_workspaceId, wait) => {
      const news = await wait("room-share", at.since, (reached) => (at.since = reached));
      if (news) read();
      return news;
    });
    return { read, at };
  }

  it("still reads the Room, at the ordinary pace, when the relay has no room for its wait", async () => {
    const { h } = await waiting();
    const { read } = room(h);
    h.probeLog.mockImplementation(async ({ shareId, hold, signal }) => {
      if (shareId === "share") return hold ? await parkedUntil(signal) : { unchanged: true };
      if (hold) throw Object.assign(new Error("Share request failed (429)"), { status: 429 });
      return { unchanged: false, hasOps: true };
    });
    const answer = await pull(h);
    expect(read).toHaveBeenCalledOnce();
    expect(answer).toMatchObject({ ok: true, status: "unchanged" });
  });

  it("asks about the Room again when its wait fails, and once more when it works again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { h } = await waiting();
      room(h);
      let broken = true;
      h.probeLog.mockImplementation(async ({ shareId }) => {
        if (shareId === "room-share" && broken) throw new Error("Share request failed (503)");
        return { unchanged: true };
      });
      const once = async () => {
        const pulled = pull(h);
        await vi.advanceTimersByTimeAsync(30_000);
        return await pulled;
      };
      expect(await once()).toMatchObject({ ok: true, askRoom: true });
      broken = false;
      expect(await once()).toMatchObject({ ok: true, askRoom: true });
      expect(await once()).not.toHaveProperty("askRoom");
    } finally {
      vi.useRealTimers();
    }
  });

  it("next waits on the Room from where the last wait got to, asking a busy log only now and then", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { h } = await waiting();
      const { at } = room(h);
      let log = 100;
      const asked = { share: 0, "room-share": 0 };
      h.probeLog.mockImplementation(async ({ shareId }) => {
        asked[shareId as keyof typeof asked]++;
        // Work outside this share keeps moving the log.
        return { unchanged: true, nextCursor: ++log };
      });
      const pulled = pull(h);
      await vi.advanceTimersByTimeAsync(35_000);
      expect(await pulled).toMatchObject({ ok: true, held: true });
      expect(asked.share).toBeLessThanOrEqual(12);
      expect(asked["room-share"]).toBeLessThanOrEqual(12);
      expect(at.since).toBeGreaterThan(100);
    } finally {
      vi.useRealTimers();
    }
  });

  const full429 = () => Object.assign(new Error("Share request failed (429)"), { status: 429 });
  const linked = (roomShareId: string) =>
    ({ roomShareId, channelWireId: "w", access: "read-write", recipientUserId: "u" }) as never;
  const openRoom = (h: Harness) => h.invoke(sharedViewAccessOperations.sharedRoom.channel, payload);

  it("ends when the window opens a Room it isn't waiting on, and not for the one it is", async () => {
    const { h, parked } = await waiting();
    const first = pull(h);
    await vi.waitFor(() => expect(parked).toHaveLength(1));
    // The Room's first read came after the wait began.
    h.readRoom.mockResolvedValue(linked("room-share"));
    await openRoom(h);
    expect(await first).toMatchObject({ ok: true, held: true });

    room(h);
    const second = pull(h);
    await vi.waitFor(() => expect(parked).toHaveLength(3));
    await openRoom(h);
    expect(parked.slice(1).some(({ signal }) => signal.aborted)).toBe(false);
    // The owner's canvas has another Room now.
    h.readRoom.mockResolvedValue(linked("room-next"));
    await openRoom(h);
    expect(await second).toMatchObject({ ok: true, held: true });
  });

  it("says at once that the Room's wait failed or works again, and otherwise keeps waiting", async () => {
    const { h, parked } = await waiting();
    room(h);
    let broken = true;
    const park = h.probeLog.getMockImplementation()!;
    h.probeLog.mockImplementation(async (input) => {
      if (input.shareId === "room-share" && broken) throw new Error("Share request failed (503)");
      return await park(input);
    });
    expect(await pull(h)).toMatchObject({ ok: true, held: true, askRoom: true });
    // Still broken, so there is nothing new to say until the share itself has news.
    const second = pull(h);
    await vi.waitFor(() => expect(parked).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(parked[1]!.signal.aborted).toBe(false);
    await h.invoke(sharedViewAccessOperations.endSharedViewWait.channel, payload);
    expect(await second).not.toHaveProperty("askRoom");
    broken = false;
    expect(await pull(h)).toMatchObject({ ok: true, held: true, askRoom: true });
  });

  it("doesn't take a log that answers for a Room it can read again", async () => {
    const { h, parked } = await waiting();
    let broken = true;
    const read = vi.fn(async () => {
      if (broken) throw new Error("Room request failed (503)");
    });
    h.followRoom.mockImplementation(async (_workspaceId, wait) => {
      if (!(await wait("room-share", 7, () => undefined))) return false;
      await read();
      return true;
    });
    const park = h.probeLog.getMockImplementation()!;
    h.probeLog.mockImplementation(async (input) =>
      input.shareId === "room-share" ? { unchanged: false, hasOps: true } : await park(input),
    );
    expect(await pull(h)).toMatchObject({ ok: true, held: true, askRoom: true });
    // The message can't be read yet, so the next wait waits on the share, and asks for it once.
    const second = pull(h);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(parked.at(-1)!.signal.aborted).toBe(false);
    await h.invoke(sharedViewAccessOperations.endSharedViewWait.channel, payload);
    expect(await second).not.toHaveProperty("askRoom");
    broken = false;
    expect(await pull(h)).toMatchObject({ ok: true, held: true, askRoom: true });
  });

  it("still asks about the Room when it works again as the share's files change", async () => {
    const { h } = await waiting();
    room(h);
    h.probeLog.mockImplementation(async ({ shareId }) => {
      if (shareId === "room-share") throw new Error("Share request failed (503)");
      return await new Promise(() => undefined);
    });
    expect(await pull(h)).toMatchObject({ ok: true, askRoom: true });
    h.probeLog.mockImplementation(async ({ shareId, hold, signal }) => {
      if (shareId === "share") return { unchanged: false, hasOps: true };
      return hold ? await parkedUntil(signal) : { unchanged: true };
    });
    // Whichever comes first, the window hears of the Room once.
    const answers = [await pull(h), await pull(h)];
    expect(answers.filter((answer) => "askRoom" in (answer as object))).toHaveLength(1);
  });

  it("ends when anything else refreshes the view, and the next one repeats nothing", async () => {
    const { h, parked } = await waiting();
    const held = pull(h);
    await vi.waitFor(() => expect(parked).toHaveLength(1));
    const slow = Promise.withResolvers<void>();
    const apply = h.reconcile.getMockImplementation()!;
    h.reconcile.mockClear();
    h.reconcile.mockImplementationOnce(async (...args) => {
      await slow.promise;
      return apply(...args);
    });
    const manual = h.invoke(sharedViewAccessOperations.refreshSharedView.channel, {
      ...payload,
      trigger: "manual",
    });
    expect(await held).toMatchObject({ ok: true, held: true });
    const next = pull(h);
    slow.resolve();
    await manual;
    await vi.waitFor(() => expect(parked).toHaveLength(2));
    expect(h.reconcile).toHaveBeenCalledOnce();
    await h.invoke(sharedViewAccessOperations.endSharedViewWait.channel, payload);
    await next;
  });

  it("reads the files again right after the Room's wait when only theirs had no room", async () => {
    const { h } = await waiting();
    const { read } = room(h);
    h.probeLog.mockImplementation(async ({ shareId, hold }) => {
      if (shareId === "share" && hold) throw full429();
      return shareId === "share" ? { unchanged: true } : { unchanged: false, hasOps: true };
    });
    expect(await pull(h)).toMatchObject({ ok: true, held: true });
    expect(read).toHaveBeenCalledOnce();
    // With no room for either, the next pull comes at the ordinary pace.
    h.probeLog.mockImplementation(async ({ hold }) => {
      if (hold) throw full429();
      return { unchanged: true };
    });
    expect(await pull(h)).not.toHaveProperty("held");
  });

  it("ends when the window asks for something else", async () => {
    const { h, parked } = await waiting();
    const pulled = pull(h);
    await vi.waitFor(() => expect(parked).toHaveLength(1));
    await h.invoke(sharedViewAccessOperations.endSharedViewWait.channel, payload);
    expect(await pulled).toMatchObject({ ok: true, status: "unchanged", held: true });
  });

  it("reads once, at the ordinary pace, when the relay has no room for another wait", async () => {
    const { h } = await waiting();
    h.probeLog.mockImplementation(async ({ hold }) => {
      if (hold) throw Object.assign(new Error("Share request failed (429)"), { status: 429 });
      return { unchanged: true };
    });
    const answer = await pull(h);
    expect(answer).toMatchObject({ ok: true, status: "unchanged" });
    expect(answer).not.toHaveProperty("held");
  });
});

it("sends a move of this canvas's widgets and says when one changed", async () => {
  const h = await harness();
  const bounds = { x: 0, y: 0, width: 400, height: 300 };
  const moves = {
    canvasId: "311cc01e-efad-4dd1-8f21-78ed4ec9492f",
    moves: [{ id: "6f1d1f43-9a4e-4d3c-9f8e-3c1a2b0d5e71", from: bounds, to: { ...bounds, x: 40 } }],
  };
  const { channel } = sharedViewAccessOperations.moveSharedWidgets;
  const payload = { workspaceId: "existing", ...moves };
  h.moveWidgets.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await h.invoke(channel, payload)).toEqual({ moved: true });
  expect(h.moveWidgets).toHaveBeenCalledWith("existing", moves, expect.any(AbortSignal));
  expect(await h.invoke(channel, payload)).toEqual({ moved: false });
  h.moveWidgets.mockClear();
  await expect(h.invoke(channel, { ...payload, roomId: "another-room" })).rejects.toThrow();
  expect(h.moveWidgets).not.toHaveBeenCalled();
});

describe("metadata-only access checks", () => {
  const payload = { workspaceId: "existing" };
  it("narrows Edit to View without expanding the pinned paths or version", async () => {
    const h = await harness();
    h.workspace.shareView!.grantedSelector.versionId = "saved-version";
    h.fetchAccess.mockResolvedValue({ access: "view" });
    expect(
      await h.invoke(sharedViewAccessOperations.checkSharedViewAccess.channel, payload),
    ).toEqual({ status: "current", access: "view" });
    expect(h.workspace.shareView!.grantedSelector).toEqual({
      paths: ["docs"],
      versionId: "saved-version",
      access: "view",
    });
    h.fetchAccess.mockResolvedValue({ access: "edit" });
    expect(
      await h.invoke(sharedViewAccessOperations.checkSharedViewAccess.channel, payload),
    ).toEqual({ status: "current", access: "view", relayStatesMore: true });
    expect(h.workspace.shareView!.grantedSelector.access).toBe("view");
    expect(h.reconcile).not.toHaveBeenCalled();
  });

  describe("when a name ends or starts and the link gives the same level", () => {
    const check = (h: Awaited<ReturnType<typeof harness>>) =>
      h.invoke(sharedViewAccessOperations.checkSharedViewAccess.channel, payload);
    const refresh = (h: Awaited<ReturnType<typeof harness>>, trigger: "background" | "manual") =>
      h.invoke(sharedViewAccessOperations.refreshSharedView.channel, { ...payload, trigger });
    async function openedAs(fromLink: boolean) {
      const h = await harness();
      h.fetchInfo.mockResolvedValue({ ...info, fromLink });
      h.fetchAccess.mockResolvedValue({ access: "edit", fromLink });
      await refresh(h, "background");
      expect(h.workspace.shareView!.fromLink).toBe(fromLink);
      h.fetchInfo.mockClear();
      return h;
    }

    it.each([
      ["a name that ended", false, true],
      ["a name given to someone who opened the link", true, false],
    ])("has the next quiet refresh save it: %s", async (_case, before, after) => {
      const h = await openedAs(before);
      await check(h);
      await refresh(h, "background");
      expect(h.fetchInfo).not.toHaveBeenCalled();
      h.fetchInfo.mockResolvedValue({ ...info, fromLink: after });
      h.fetchAccess.mockResolvedValue({ access: "edit", fromLink: after });
      await check(h);
      await refresh(h, "background");
      expect(personalAppsAllowed(h.workspace.shareView)).toBe(!after);
      // Then quiet refreshes stay cheap, also when a relay doesn't say.
      h.fetchAccess.mockResolvedValue({ access: "edit" });
      await check(h);
      await refresh(h, "background");
      expect(h.fetchInfo).toHaveBeenCalledOnce();
    });

    it("ends on the relay's answer when a check or a refresh answers late", async () => {
      const lateCheck = await openedAs(false);
      const access = Promise.withResolvers<{ access: "edit"; fromLink: boolean }>();
      lateCheck.fetchAccess.mockClear();
      lateCheck.fetchAccess.mockReturnValueOnce(access.promise);
      const checking = check(lateCheck);
      await vi.waitFor(() => expect(lateCheck.fetchAccess).toHaveBeenCalledOnce());
      lateCheck.fetchInfo.mockResolvedValue({ ...info, fromLink: true });
      await refresh(lateCheck, "manual");
      access.resolve({ access: "edit", fromLink: false });
      await checking;
      expect(lateCheck.workspace.shareView!.fromLink).toBe(true);
      await refresh(lateCheck, "background");
      expect(lateCheck.workspace.shareView!.fromLink).toBe(true);

      const lateRefresh = await openedAs(false);
      const read = Promise.withResolvers<typeof info & { fromLink: boolean }>();
      lateRefresh.fetchInfo.mockReturnValueOnce(read.promise);
      const refreshing = refresh(lateRefresh, "manual");
      await vi.waitFor(() => expect(lateRefresh.fetchInfo).toHaveBeenCalledOnce());
      lateRefresh.fetchAccess.mockResolvedValue({ access: "edit", fromLink: true });
      await check(lateRefresh);
      read.resolve({ ...info, fromLink: false });
      await refreshing;
      lateRefresh.fetchInfo.mockResolvedValue({ ...info, fromLink: true });
      await refresh(lateRefresh, "background");
      expect(lateRefresh.workspace.shareView!.fromLink).toBe(true);
    });

    it.each([
      ["asks for changes", false, true],
      ["asks for changes", true, false],
      ["applies changes", false, true],
      ["applies changes", true, false],
    ] as const)(
      "keeps a check's answer while a quiet refresh %s (from a link: %s, then %s)",
      async (during, before, after) => {
        const h = await openedAs(before);
        h.fetchAccess.mockResolvedValue({ access: "edit", fromLink: after });
        h.fetchInfo.mockResolvedValue({ ...info, fromLink: after });
        h.probeLog.mockImplementationOnce(async () => {
          if (during === "asks for changes") await check(h);
          return { unchanged: false, hasOps: true };
        });
        const apply = h.reconcile.getMockImplementation()!;
        h.reconcile.mockImplementationOnce(async (...args) => {
          if (during === "applies changes") await check(h);
          return apply(...args);
        });
        await refresh(h, "background");
        await refresh(h, "background");
        expect(personalAppsAllowed(h.workspace.shareView)).toBe(!after);
        await refresh(h, "background");
        expect(h.fetchInfo).toHaveBeenCalledOnce();
      },
    );

    it("still syncs Notices when the refresh it asks for only moves the cursor", async () => {
      const h = await openedAs(true);
      h.fetchAccess.mockResolvedValue({ access: "edit", fromLink: false });
      await check(h);
      h.reconcile.mockImplementationOnce(async (_lease, _target, _request, onPullCommitted) => {
        onPullCommitted?.({ cursor: 43, changes: [] });
        return { kind: "refresh", outcome: { ...outcome, changedPaths: 0, refusedOps: 0 } };
      });
      h.syncNotices.mockClear();
      await refresh(h, "background");
      expect(h.fetchInfo).toHaveBeenCalledOnce();
      expect(h.syncNotices).toHaveBeenCalledOnce();
    });

    it("tells the window once about edits a pull replaced, even when that refresh failed", async () => {
      const h = await openedAs(false);
      const edit = { path: "docs/plan.md", momentId: "moment-mine" };
      h.probeLog.mockResolvedValue({ unchanged: false, hasOps: true });
      h.reconcile.mockImplementationOnce(
        async (_lease, _target, _request, _pulled, onKeptEdits) => {
          onKeptEdits?.([edit]);
          throw new Error("the engine stopped");
        },
      );
      await expect(refresh(h, "manual")).rejects.toThrow("the engine stopped");
      expect(await refresh(h, "manual")).toMatchObject({ ok: true, keptEdits: [edit] });
      expect(await refresh(h, "manual")).not.toHaveProperty("keptEdits");
    });

    it("still lowers the level at once, from one read", async () => {
      const h = await openedAs(false);
      h.fetchAccess.mockClear();
      h.fetchAccess.mockResolvedValue({ access: "view", fromLink: true });
      expect(await check(h)).toEqual({ status: "current", access: "view" });
      expect(h.fetchAccess).toHaveBeenCalledOnce();
      expect(h.workspace.shareView!.grantedSelector.access).toBe("view");
    });
  });

  describe("when the owner raised this person's level", () => {
    const check = (h: Awaited<ReturnType<typeof harness>>) =>
      h.invoke(sharedViewAccessOperations.checkSharedViewAccess.channel, payload);
    const refresh = (h: Awaited<ReturnType<typeof harness>>, trigger: "background" | "manual") =>
      h.invoke(sharedViewAccessOperations.refreshSharedView.channel, { ...payload, trigger });
    const view = { paths: ["docs"], versionId: null, access: "view" as const };
    async function openAtView() {
      const h = await harness();
      h.workspace.shareView!.grantedSelector = { ...view };
      h.fetchInfo.mockResolvedValue({ ...info, selector: view });
      h.fetchAccess.mockResolvedValue({ access: "view" });
      await refresh(h, "background");
      for (const mock of [
        h.fetchInfo,
        h.fetchAccess,
        h.setView,
        h.recordIdentity,
        h.reconcile,
        h.notify,
      ])
        mock.mockClear();
      return h;
    }

    it.each([
      ["view", "comment"],
      ["view", "edit"],
      ["comment", "edit"],
    ] as const)(
      "says the relay states more for a pin at %s and a stated %s, and widens nothing itself",
      async (pinned, stated) => {
        const h = await openAtView();
        h.workspace.shareView!.grantedSelector = { ...view, access: pinned };
        h.fetchAccess.mockResolvedValue({ access: stated });
        expect(await check(h)).toEqual({
          status: "current",
          access: pinned,
          relayStatesMore: true,
        });
        expect(h.workspace.shareView!.grantedSelector).toEqual({ ...view, access: pinned });
        for (const mock of [h.fetchInfo, h.setView, h.recordIdentity, h.reconcile, h.notify])
          expect(mock).not.toHaveBeenCalled();
      },
    );
  });
});

describe("registered received-view handlers", () => {
  it("opens a share once its large file has arrived", async () => {
    const h = await harness();
    const arriving = {
      kind: "refresh" as const,
      outcome: {
        ok: false as const,
        changedPaths: 0,
        errorKind: "file-arriving" as const,
        errorMessage: "still downloading",
      },
    };
    for (let refresh = 0; refresh < 3; refresh += 1) h.reconcile.mockResolvedValueOnce(arriving);
    h.reconcile.mockClear();
    await h.invoke(sharedViewAccessOperations.openSharedView.channel, h.openPayload);
    expect(h.reconcile).toHaveBeenCalledTimes(4);
  });

  it("does not open a share as complete once another account signs in during its download", async () => {
    const h = await harness();
    h.reconcile.mockClear();
    h.reconcile.mockResolvedValueOnce({
      kind: "refresh" as const,
      outcome: {
        ok: true as const,
        status: "unchanged" as const,
        changedPaths: 0,
        excludedPaths: [],
        unjournalablePaths: [],
        collisionRecordQuarantined: false,
        refusedOps: 0,
        refusedDetail: null,
      },
      notAsked: true as const,
    });
    await expect(
      h.invoke(sharedViewAccessOperations.openSharedView.channel, h.openPayload),
    ).rejects.toThrow("could not open the share");
    expect(h.reconcile).toHaveBeenCalledOnce();
  });

  it("registers open before refresh and rejects untrusted or malformed inputs before work", async () => {
    const h = await harness();
    expect([...h.handlers.keys()]).toEqual([
      sharedViewAccessOperations.openSharedView.channel,
      sharedViewAccessOperations.refreshSharedView.channel,
      sharedViewAccessOperations.endSharedViewWait.channel,
      sharedViewAccessOperations.retryShareViewRebuild.channel,
      sharedViewAccessOperations.dismissShareCaptureNotice.channel,
      sharedViewAccessOperations.dismissAccessSavedNotice.channel,
      sharedViewAccessOperations.checkSharedViewAccess.channel,
      sharedViewAccessOperations.sharedRoom.channel,
      sharedViewAccessOperations.sendSharedRoomPosts.channel,
      sharedViewAccessOperations.moveSharedWidgets.channel,
    ]);
    for (const channel of h.handlers.keys())
      await expect(h.invoke(channel, null, false)).rejects.toThrow("untrusted");
    await expect(
      h.invoke(sharedViewAccessOperations.openSharedView.channel, { rootPath: "", shareCode: "x" }),
    ).rejects.toThrow();
    await expect(
      h.invoke(sharedViewAccessOperations.refreshSharedView.channel, { workspaceId: "" }),
    ).rejects.toThrow();
    await expect(
      h.invoke(sharedViewAccessOperations.checkSharedViewAccess.channel, { workspaceId: "" }),
    ).rejects.toThrow();
    expect(h.fetchAccess).not.toHaveBeenCalled();
    expect(h.load).not.toHaveBeenCalled();
    expect(h.startup).not.toHaveBeenCalled();
  });

  it("rejects a foreign relay before preflight and retains preflight-before-root ordering", async () => {
    const h = await harness();
    await expect(
      h.invoke(sharedViewAccessOperations.openSharedView.channel, {
        ...h.openPayload,
        shareCode: "broken",
      }),
    ).rejects.toThrow("share code");
    expect(h.load).not.toHaveBeenCalled();
    await expect(
      h.invoke(sharedViewAccessOperations.openSharedView.channel, {
        ...h.openPayload,
        shareCode: buildShareCode({ shareId: "share", relayUrl: "https://foreign.example.test" }),
      }),
    ).rejects.toThrow("different server");
    expect(h.fetchInfo).not.toHaveBeenCalled();
    await expect(
      h.invoke(sharedViewAccessOperations.openSharedView.channel, {
        ...h.openPayload,
        rootPath: `${h.openPayload.rootPath}-sibling`,
      }),
    ).rejects.toThrow("chosen through dohc");
    expect(h.fetchInfo).toHaveBeenCalledOnce();
    expect(h.readDir).not.toHaveBeenCalled();
    expect(h.mkdir).not.toHaveBeenCalled();
  });

  it("refuses chat-only shares and populated folders before creation", async () => {
    const h = await harness();
    h.fetchInfo.mockResolvedValue({ ...info, selector: null });
    await expect(
      h.invoke(sharedViewAccessOperations.openSharedView.channel, h.openPayload),
    ).rejects.toThrow();
    expect(h.readDir).not.toHaveBeenCalled();
    h.fetchInfo.mockResolvedValue(info);
    h.readDir.mockResolvedValue(["keep.md"]);
    await expect(
      h.invoke(sharedViewAccessOperations.openSharedView.channel, h.openPayload),
    ).rejects.toThrow("empty folder");
    expect(h.mkdir).not.toHaveBeenCalled();
    expect(h.createFolder).not.toHaveBeenCalled();
  });

  describe("opening an invitation again", () => {
    const channel = sharedViewAccessOperations.openSharedView.channel;
    // What the card shows for a press that failed.
    const wordsOf = (press: unknown) =>
      Promise.resolve(press).then(
        () => "opened",
        (error: unknown) => ipcErrorMessage(error, "dohc could not open this canvas."),
      );

    it("answers with this account's copy, and makes no other", async () => {
      const h = await harness();
      await expect(h.invoke(channel, { ...h.openPayload, reopen: true })).resolves.toMatchObject({
        workspace: { workspaceId: "existing" },
      });
      expect(h.fetchInfo).toHaveBeenCalledOnce();
      expect(h.createFolder).not.toHaveBeenCalled();
      // Without `reopen` the same share still makes a second copy.
      await h.invoke(channel, h.openPayload);
      expect(h.createFolder).toHaveBeenCalledOnce();
    });

    it.each([
      ["ended", { ended: true }],
      ["another account's", { recipientUserId: "someone-else" }],
      ["another server's", { relayUrl: "https://other.example.test" }],
      ["another share's", { shareId: "other" }],
    ])("leaves an %s copy alone and opens a new one", async (_whose, change) => {
      const h = await harness();
      h.workspace.shareView = { ...h.workspace.shareView!, ...change };
      const opened = (await h.invoke(channel, { ...h.openPayload, reopen: true })) as {
        workspace: { workspaceId: string };
      };
      expect(opened.workspace.workspaceId).not.toBe("existing");
      expect(h.createFolder).toHaveBeenCalledOnce();
    });

    it("makes one copy for two presses at once", async () => {
      const h = await harness();
      h.registry.clear();
      const payload = { ...h.openPayload, reopen: true };
      const [first, second] = await Promise.all([
        h.invoke(channel, payload),
        h.invoke(channel, payload),
      ]);
      expect(second).toEqual(first);
      expect(h.createFolder).toHaveBeenCalledOnce();
    });

    // The first pull is still copying: the copy is listed and unfinished.
    async function whileCopying() {
      const h = await harness();
      h.registry.clear();
      let finish = (_error?: Error) => {};
      const held = new Promise<void>((resolve, reject) => {
        finish = (error) => (error ? reject(error) : resolve());
      });
      const pull = h.reconcile.getMockImplementation()!;
      h.reconcile.mockImplementationOnce(async (...args) => {
        await held;
        return pull(...args);
      });
      const first = h.invoke(channel, h.openPayload) as Promise<{
        workspace: { workspaceId: string };
      }>;
      await vi.waitFor(() => expect(h.reconcile).toHaveBeenCalledOnce());
      expect(h.registry.size).toBe(1);
      // Presses the invitation, and returns once the press waits.
      const pressAndWait = async () => {
        const [warms, lookups] = [h.warm.mock.calls.length, h.fetchInfo.mock.calls.length];
        const answered = vi.fn();
        const pressed = h.invoke(channel, { ...h.openPayload, reopen: true });
        void pressed.then(answered, answered);
        await vi.waitFor(() => expect(h.warm).toHaveBeenCalledTimes(warms + 1));
        await new Promise((resolve) => setImmediate(resolve));
        // An open of its own would have looked the share up by now.
        expect(h.fetchInfo).toHaveBeenCalledTimes(lookups);
        expect(answered).not.toHaveBeenCalled();
        return { pressed };
      };
      return { h, first, finish, pressAndWait };
    }

    it("waits for a copy still being made, also from a pasted code", async () => {
      const { h, first, finish, pressAndWait } = await whileCopying();
      const { pressed } = await pressAndWait();
      finish();
      expect(await pressed).toEqual(await first);
      expect(h.createFolder).toHaveBeenCalledOnce();
    });

    it("still waits after a second open of the share failed", async () => {
      const { h, first, finish, pressAndWait } = await whileCopying();
      h.readDir.mockResolvedValueOnce(["copied.md"]);
      await expect(h.invoke(channel, h.openPayload)).rejects.toThrow("Choose an empty folder.");
      const { pressed } = await pressAndWait();
      finish();
      expect(await pressed).toEqual(await first);
      expect(h.createFolder).toHaveBeenCalledOnce();
    });

    it("says in its own words when the pasted open it waited for failed, then opens", async () => {
      const { h, first, finish, pressAndWait } = await whileCopying();
      const { pressed } = await pressAndWait();
      finish(new Error("the connection dropped"));
      await expect(first).rejects.toThrow("choose another empty folder");
      await expect(pressed).rejects.toThrow("dohc could not open the share. Try again.");
      await h.invoke(channel, { ...h.openPayload, reopen: true });
      expect(h.registry.size).toBe(1);
    });

    it("does not stop an open still looking the share up when pressed again", async () => {
      const h = await harness();
      h.registry.clear();
      let answer = () => {};
      h.fetchInfo.mockImplementationOnce(
        () => new Promise((resolve) => (answer = () => resolve(info))),
      );
      const payload = { ...h.openPayload, reopen: true };
      const first = h.invoke(channel, payload);
      await vi.waitFor(() => expect(h.fetchInfo).toHaveBeenCalledOnce());
      const again = h.invoke(channel, payload);
      await vi.waitFor(() => expect(h.warm).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setImmediate(resolve));
      answer();
      expect(await again).toEqual(await first);
      expect(h.createFolder).toHaveBeenCalledOnce();
    });

    it("shows every waiting press the same words, and starts no other open", async () => {
      const h = await harness();
      h.registry.clear();
      h.createFolder.mockRejectedValueOnce(new Error("disk"));
      const payload = { ...h.openPayload, reopen: true };
      const presses = [1, 2, 3].map(() => wordsOf(h.invoke(channel, payload)));
      const words = "dohc could not open the share. Check your connection, then try again.";
      expect(await Promise.all(presses)).toEqual([words, words, words]);
      expect(h.createFolder).toHaveBeenCalledOnce();
    });

    it.each([200, 400])(
      "stops waiting for an unfinished %i answer, and opens on the next press",
      async (status) => {
        const answers: ServerResponse[] = [];
        const server = createServer((_request, response) => {
          const first = answers.push(response) === 1;
          response.writeHead(first ? status : 200, { "content-type": "application/json" });
          // The first answer starts, and stays unfinished.
          if (first) response.write(" ");
          else response.end(JSON.stringify({ ...info, access: info.selector!.access }));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        onTestFinished(() => {
          server.closeAllConnections();
          server.close();
        });
        const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const limit = new AbortController();
        const limits = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(limit.signal);
        const h = await harness();
        h.registry.clear();
        const begun = vi.fn();
        const request: typeof fetch = async (...args) => {
          const response = await fetch(...args);
          begun();
          return response;
        };
        h.fetchInfo.mockImplementation((input) =>
          fetchShareViewInfo({
            ...input,
            relay: { ...input.relay, baseUrl, fetch: relayApiFetch(request) },
          }),
        );
        const payload = { ...h.openPayload, reopen: true };
        const presses = [1, 2].map(() => wordsOf(h.invoke(channel, payload)));
        await vi.waitFor(() => expect(begun).toHaveBeenCalledOnce());
        limit.abort(new DOMException("The operation timed out.", "TimeoutError"));
        const words = "The server did not answer in time. Try again.";
        expect(await Promise.all(presses)).toEqual([words, words]);
        expect(limits).toHaveBeenCalledExactlyOnceWith(15_000);
        expect(h.createFolder).not.toHaveBeenCalled();

        await expect(h.invoke(channel, payload)).resolves.toMatchObject({
          workspace: { shareView: {} },
        });
        expect(answers).toHaveLength(2);
        expect(h.createFolder).toHaveBeenCalledOnce();
        expect(h.registry.size).toBe(1);
      },
    );

    it("asks to try again when the server session changed during the lookup", async () => {
      const h = await harness();
      h.registry.clear();
      h.fetchInfo.mockImplementationOnce(async () => {
        await h.load();
        return info;
      });
      const payload = { ...h.openPayload, reopen: true };
      expect(await wordsOf(h.invoke(channel, payload))).toBe(
        "Your server session changed. Try again.",
      );
      expect(h.createFolder).not.toHaveBeenCalled();
      await h.invoke(channel, payload);
      expect(h.registry.size).toBe(1);
    });

    it("asks to press again, not for a folder, when files took its folder meanwhile", async () => {
      const h = await harness();
      h.registry.clear();
      h.readDir.mockResolvedValueOnce(["left.md"]);
      await expect(h.invoke(channel, { ...h.openPayload, reopen: true })).rejects.toThrow(
        "dohc could not open the share. Try again.",
      );
    });

    it("gives another account its own copy, not the one being made", async () => {
      const { h, first, finish } = await whileCopying();
      h.cache.set({ ...credentials, userId: "someone-else" });
      const rootPath = `${h.openPayload.rootPath} 2`;
      h.roots.approveRoot(rootPath);
      const other = (await h.invoke(channel, { ...h.openPayload, rootPath, reopen: true })) as {
        workspace: { workspaceId: string };
      };
      finish();
      expect(other.workspace.workspaceId).not.toBe((await first).workspace.workspaceId);
      expect(h.registry.get(other.workspace.workspaceId)!.shareView!.recipientUserId).toBe(
        "someone-else",
      );
    });

    it("skips a damaged entry in the workspace list", async () => {
      const h = await harness();
      h.registry.set("damaged", {
        ...h.workspace,
        workspaceId: "damaged",
        shareView: null as unknown as undefined,
      });
      h.registry.delete("existing");
      h.registry.set("existing", h.workspace);
      await expect(h.invoke(channel, { ...h.openPayload, reopen: true })).resolves.toMatchObject({
        workspace: { workspaceId: "existing" },
      });
    });

    it("says the share ended, not that a code is wrong", async () => {
      const h = await harness();
      h.fetchInfo.mockRejectedValueOnce(new ShareUnavailableError());
      await expect(h.invoke(channel, { ...h.openPayload, reopen: true })).rejects.toThrow(
        "This share ended before it could be opened. Ask the owner to share again.",
      );
    });

    it("never tells the person to choose a folder they were not shown", async () => {
      const h = await harness();
      h.registry.clear();
      h.createFolder.mockRejectedValueOnce(new Error("disk"));
      const failure = await Promise.resolve(
        h.invoke(channel, { ...h.openPayload, reopen: true }),
      ).then(
        () => "",
        (error: Error) => error.message,
      );
      expect(failure).not.toBe("");
      expect(failure).not.toContain("folder");
    });
  });

  describe("a refresh after the owner changed this person's level", () => {
    const refresh = (h: Awaited<ReturnType<typeof harness>>, trigger?: "background" | "manual") =>
      h.invoke(sharedViewAccessOperations.refreshSharedView.channel, {
        workspaceId: "existing",
        ...(trigger ? { trigger } : {}),
      });
    const view = { paths: ["docs"], versionId: null, access: "view" as const };

    async function pinnedAt(access: "view" | "edit") {
      const h = await harness();
      h.workspace.shareView!.grantedSelector = { ...view, access };
      const pinnedAtPull: unknown[] = [];
      h.reconcile.mockImplementation(async (_lease, _target, _request, onCursorCommitted) => {
        h.steps.push("reconcile");
        pinnedAtPull.push(h.registry.get("existing")!.shareView!.grantedSelector);
        onCursorCommitted?.({ cursor: 42, changes: [] });
        return { kind: "refresh", outcome };
      });
      return { h, pinnedAtPull };
    }

    it("stops offering edits after a downgrade: the pin and the pull take View, and what was not sent is kept", async () => {
      const { h, pinnedAtPull } = await pinnedAt("edit");
      h.fetchInfo.mockResolvedValue({ ...info, selector: view });
      h.narrow.mockImplementationOnce(async (_lease, _target, assertCurrent, commit) => {
        assertCurrent();
        await commit(["docs/draft.md"], { paths: ["docs/sent.md"], unchecked: false, checked: 1 });
      });
      expect(() => requireShareViewProposalScope(h.workspace.shareView)).not.toThrow();
      await expect(refresh(h)).resolves.toMatchObject({ ok: true });
      expect(h.narrow).toHaveBeenCalledOnce();
      expect(h.workspace.shareView).toMatchObject({
        grantedSelector: view,
        unsavedPaths: ["docs/draft.md"],
        unconfirmedChanges: { paths: ["docs/sent.md"], unchecked: false, checked: 1 },
      });
      expect(pinnedAtPull).toEqual([view]);
      expect(h.recordIdentity).not.toHaveBeenCalled();
      expect(h.surfaces).toHaveBeenCalledOnce();
      expect(h.notify).toHaveBeenLastCalledWith({ workspaceId: "existing", summaryChanged: true });
      expect(() => requireShareViewProposalScope(h.workspace.shareView)).toThrow();
      expect(workspaceSummaryFor(h.workspace).shareView?.access).toBe("view");
    });
  });

  it("refuses a refresh signed in on another relay before metadata, edit identity and the local refresh", async () => {
    const h = await harness();
    h.cache.set({ ...credentials, relayUrl: "https://other.example.test" });
    await expect(
      h.invoke(sharedViewAccessOperations.refreshSharedView.channel, { workspaceId: "existing" }),
    ).resolves.toMatchObject({ ok: false, errorKind: "unauthorized" });
    expect(h.fetchInfo).not.toHaveBeenCalled();
    expect(h.recordIdentity).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
  });
});
