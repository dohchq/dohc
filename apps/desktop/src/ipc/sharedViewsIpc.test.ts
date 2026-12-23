import { afterEach, describe, expect, it, vi } from "vitest";
import { sharedViewAccessOperations } from "./bridgeContract";
import { requireShareViewProposalScope } from "../workspaces/shareProposals";
import { workspaceSummaryFor } from "../workspaces/workspaceSummaryProjection";
import { buildShareCode } from "../workspaces/syncCode";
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

  it("follows the grant that decides from a name to a link and back, at the same level", async () => {
    const h = await harness();
    h.workspace.shareView!.fromLink = false;
    const stated = async (fromLink?: boolean) => {
      h.fetchAccess.mockResolvedValue({
        access: "edit",
        ...(fromLink === undefined ? {} : { fromLink }),
      });
      await h.invoke(sharedViewAccessOperations.checkSharedViewAccess.channel, payload);
      return personalAppsAllowed(h.workspace.shareView);
    };
    expect(await stated(false)).toBe(true);
    expect(h.notify).not.toHaveBeenCalled();
    // The owner took the name off, and the link they opened gives the same level.
    expect(await stated(true)).toBe(false);
    expect(h.notify).toHaveBeenCalledWith({ workspaceId: "existing", summaryChanged: true });
    // A relay that doesn't say leaves the last answer.
    expect(await stated()).toBe(false);
    expect(await stated(false)).toBe(true);
    expect(h.fetchInfo).not.toHaveBeenCalled();
  });

  describe("when a refresh and a check overlap as the deciding grant changes", () => {
    const check = (h: Awaited<ReturnType<typeof harness>>) =>
      h.invoke(sharedViewAccessOperations.checkSharedViewAccess.channel, payload);
    const refresh = (h: Awaited<ReturnType<typeof harness>>, trigger: "background" | "manual") =>
      h.invoke(sharedViewAccessOperations.refreshSharedView.channel, { ...payload, trigger });

    it.each([
      ["a name that ended", false, true],
      ["an invitation the refresh claimed", true, false],
    ])("asks again when a refresh answered first: %s", async (_case, before, after) => {
      const h = await harness();
      h.workspace.shareView!.fromLink = before;
      const older = Promise.withResolvers<{ access: "edit"; fromLink: boolean }>();
      h.fetchAccess
        .mockReturnValueOnce(older.promise)
        .mockResolvedValue({ access: "edit", fromLink: after });
      const checking = check(h);
      await vi.waitFor(() => expect(h.fetchAccess).toHaveBeenCalledOnce());
      h.fetchInfo.mockResolvedValue({ ...info, fromLink: after });
      await refresh(h, "manual");
      expect(h.workspace.shareView!.fromLink).toBe(after);
      older.resolve({ access: "edit", fromLink: before });
      await checking;
      expect(h.fetchAccess).toHaveBeenCalledTimes(2);
      expect(h.workspace.shareView!.fromLink).toBe(after);
    });

    it("keeps a check's answer over a refresh that asked first, and refreshes again", async () => {
      const h = await harness();
      h.workspace.shareView!.fromLink = false;
      const older = Promise.withResolvers<typeof info & { fromLink: boolean }>();
      h.fetchInfo.mockReturnValueOnce(older.promise);
      const refreshing = refresh(h, "manual");
      await vi.waitFor(() => expect(h.fetchInfo).toHaveBeenCalledOnce());
      h.fetchAccess.mockResolvedValue({ access: "edit", fromLink: true });
      await check(h);
      older.resolve({ ...info, fromLink: false });
      await refreshing;
      expect(h.workspace.shareView!.fromLink).toBe(true);
      h.fetchInfo.mockResolvedValue({ ...info, fromLink: true });
      await refresh(h, "background");
      expect(h.fetchInfo).toHaveBeenCalledTimes(2);
      expect(h.workspace.shareView!.fromLink).toBe(true);
    });

    it.each([
      [
        "another refresh answered while it asked again",
        { access: "edit" as const, fromLink: true },
      ],
      ["asking again failed", new Error("offline")],
    ])("reads in full next time when %s", async (_case, again) => {
      const h = await harness();
      h.workspace.shareView!.fromLink = false;
      const first = Promise.withResolvers<{ access: "edit"; fromLink: boolean }>();
      const second = Promise.withResolvers<{ access: "edit"; fromLink: boolean }>();
      h.fetchAccess.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      h.fetchInfo.mockResolvedValue({ ...info, fromLink: false });
      const checking = check(h);
      await vi.waitFor(() => expect(h.fetchAccess).toHaveBeenCalledOnce());
      await refresh(h, "background");
      first.resolve({ access: "edit", fromLink: false });
      await vi.waitFor(() => expect(h.fetchAccess).toHaveBeenCalledTimes(2));
      // Asked before the name ended, and answered after.
      await refresh(h, "manual");
      if (again instanceof Error) second.reject(again);
      else second.resolve(again);
      await checking;
      const reads = h.fetchInfo.mock.calls.length;
      h.fetchInfo.mockResolvedValue({ ...info, fromLink: true });
      await refresh(h, "background");
      expect(h.fetchInfo).toHaveBeenCalledTimes(reads + 1);
      expect(personalAppsAllowed(h.workspace.shareView)).toBe(false);
    });

    it("keeps the later answer when two windows check at once", async () => {
      const h = await harness();
      h.workspace.shareView!.fromLink = true;
      const older = Promise.withResolvers<{ access: "edit"; fromLink: boolean }>();
      h.fetchAccess
        .mockReturnValueOnce(older.promise)
        .mockResolvedValue({ access: "edit", fromLink: true });
      const first = check(h);
      await vi.waitFor(() => expect(h.fetchAccess).toHaveBeenCalledOnce());
      const { channel } = sharedViewAccessOperations.checkSharedViewAccess;
      expect(
        await h.handlers.get(channel)!({ sender: "another window", trusted: true }, payload),
      ).toMatchObject({ status: "current" });
      older.resolve({ access: "edit", fromLink: false });
      await first;
      expect(h.workspace.shareView!.fromLink).toBe(true);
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
  it("registers open before refresh and rejects untrusted or malformed inputs before work", async () => {
    const h = await harness();
    expect([...h.handlers.keys()]).toEqual([
      sharedViewAccessOperations.openSharedView.channel,
      sharedViewAccessOperations.refreshSharedView.channel,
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
