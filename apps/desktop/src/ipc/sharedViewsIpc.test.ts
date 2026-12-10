import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayUnauthorizedError, ShareUnavailableError } from "@dohc/workspace-contracts/relay";
import {
  claimWorkspace,
  closeTestStorages,
  createShare,
  inspectDatabase,
  storagePath,
  testHandler,
  testStorage,
  request,
} from "@dohc/sync-relay/testing";
import { sharedViewAccessOperations } from "./bridgeContract";
import { shareCaptureNoticeState } from "../workspaces/shareCaptureNotice";
import { fetchShareViewAccess, type ShareViewInfo } from "../workspaces/shareViewInfo";
import { requireShareViewProposalScope } from "../workspaces/shareProposals";
import { workspaceSummaryFor } from "../workspaces/workspaceSummaryProjection";
import { buildShareCode } from "../workspaces/syncCode";
import { deferred } from "../testing/deferred";
import {
  createSharedViewsIpcHarness as harness,
  credentials,
  info,
  outcome,
} from "../testing/sharedViewsIpcHarness";
import { canonicalWorkspaceRoot, createWorkspaceFolder } from "../workspaces/createWorkspaceFolder";
import { assertActiveWorkspaceOperationLease } from "../workspaces/workspaceAssets";
import { createTestScratch } from "../workspaces/testTemp";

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

it("opens a share into a folder chosen through a link and refreshes it under the folder's real path", async () => {
  const real = await createTestScratch("dohc-share-real-");
  const chosen = join(await createTestScratch("dohc-share-link-"), "received");
  await symlink(real, chosen, process.platform === "win32" ? "junction" : "dir");
  const homeDir = await createTestScratch("dohc-share-home-");
  const stateDir = await createTestScratch("dohc-share-state-");
  const h = await harness({
    rootPath: await createTestScratch("dohc-share-existing-"),
    canonicalizeRoot: canonicalWorkspaceRoot,
  });
  h.roots.approveRoot(chosen);
  h.createFolder.mockImplementation((input) =>
    createWorkspaceFolder({
      ...input,
      homeDir,
      stateDir,
      kind: "personal",
      computer: { installId: "install-here", label: "This Mac" },
    }),
  );
  // The real share files refuse a lease taken on another spelling of the root.
  h.reconcile.mockImplementation(async (lease) => {
    assertActiveWorkspaceOperationLease(canonicalWorkspaceRoot(real), lease);
    return { kind: "refresh", outcome };
  });

  await expect(
    h.invoke(sharedViewAccessOperations.openSharedView.channel, {
      ...h.openPayload,
      rootPath: chosen,
    }),
  ).resolves.toBeTruthy();

  const opened = [...h.registry.values()].filter(
    (entry) => entry.workspaceId !== h.workspace.workspaceId,
  );
  expect(opened.map((entry) => entry.rootPath)).toEqual([canonicalWorkspaceRoot(real)]);
  expect(h.reconcile).toHaveBeenCalledOnce();
});

describe("share capture Notice dismissal", () => {
  it("persists dismissal without changing protection or accepting a stale Notice", async () => {
    const h = await harness();
    const view = h.workspace.shareView!;
    view.unsavedPaths = ["docs/locked.md"];
    view.unconfirmedChanges = { paths: ["docs/local.yaml"], unchecked: false, checked: 1 };
    const payload = {
      workspaceId: h.workspace.workspaceId,
      shareId: view.shareId,
      key: shareCaptureNoticeState(view.unsavedPaths, view.unconfirmedChanges, false).key,
    };
    await h.invoke(sharedViewAccessOperations.dismissShareCaptureNotice.channel, {
      ...payload,
      key: "old",
    });
    expect(h.setView).not.toHaveBeenCalled();
    await h.invoke(sharedViewAccessOperations.dismissShareCaptureNotice.channel, payload);
    const saved = JSON.parse(
      JSON.stringify(h.registry.get(h.workspace.workspaceId)),
    ) as typeof h.workspace;
    expect(saved.shareView?.unconfirmedChanges?.dismissedKey).toBe(payload.key);
    expect(saved.shareView?.unsavedPaths).toEqual(["docs/locked.md"]);
    expect(h.notify).toHaveBeenCalledWith({
      workspaceId: h.workspace.workspaceId,
      summaryChanged: true,
    });
    expect(h.storeFor).not.toHaveBeenCalled();
  });
  it("rejects an untrusted or inactive sender", async () => {
    const h = await harness();
    const payload = {
      workspaceId: h.workspace.workspaceId,
      shareId: h.workspace.shareView!.shareId,
      key: "old",
    };
    await expect(
      h.invoke(sharedViewAccessOperations.dismissShareCaptureNotice.channel, payload, false),
    ).rejects.toThrow();
    h.retireRenderer();
    await expect(
      h.invoke(sharedViewAccessOperations.dismissShareCaptureNotice.channel, payload),
    ).rejects.toThrow();
    expect(h.setView).not.toHaveBeenCalled();
  });
});

describe("recovery folder Notice dismissal", () => {
  it("forgets only the folder the Notice named, and keeps the rest of the view", async () => {
    const h = await harness();
    const view = h.workspace.shareView!;
    view.accessSaved = { folder: ".dohc/local/recovery/new", count: 2 };
    const channel = sharedViewAccessOperations.dismissAccessSavedNotice.channel;
    await h.invoke(channel, {
      workspaceId: h.workspace.workspaceId,
      folder: ".dohc/local/recovery/old",
    });
    expect(h.setView).not.toHaveBeenCalled();
    await h.invoke(channel, {
      workspaceId: h.workspace.workspaceId,
      folder: ".dohc/local/recovery/new",
    });
    const saved = JSON.parse(
      JSON.stringify(h.registry.get(h.workspace.workspaceId)),
    ) as typeof h.workspace;
    expect(saved.shareView).not.toHaveProperty("accessSaved");
    expect(saved.shareView?.shareId).toBe(view.shareId);
    expect(h.notify).toHaveBeenCalledWith({
      workspaceId: h.workspace.workspaceId,
      summaryChanged: true,
    });
  });
});

describe("metadata-only access checks", () => {
  it("discovers a real relay's Edit-to-View downgrade and revocation", async () => {
    const storage = await testStorage();
    try {
      const relay = testHandler(storage);
      await claimWorkspace(relay, "granter", "owner");
      const shareId = await createShare(relay, "granter", "owner", {
        recipientUserId: "recipient",
        paths: ["tasks"],
        access: "edit",
      });
      const h = await harness();
      h.workspace.shareView!.shareId = shareId;
      h.workspace.shareView!.grantedSelector.paths = ["tasks"];
      h.workspace.shareView!.relayUrl = "http://relay.test";
      h.cache.set({ ...credentials, relayUrl: "http://relay.test", token: "user:recipient" });
      h.fetchAccess.mockImplementation((input) =>
        fetchShareViewAccess({
          ...input,
          relay: { ...input.relay, fetch: async (url, init) => relay(new Request(url, init)) },
        }),
      );
      const checkAccess = () =>
        h.invoke(sharedViewAccessOperations.checkSharedViewAccess.channel, {
          workspaceId: "existing",
        });
      expect(await checkAccess()).toEqual({ status: "current", access: "edit" });
      const db = inspectDatabase(storagePath(storage));
      // Named-grant retuning has no public route yet. Seed its current View
      // state in the real relay store; the authenticated GET remains real.
      db.prepare("UPDATE sync_relay_share_grants SET access = 'view' WHERE share_id = ?").run(
        shareId,
      );
      expect(await checkAccess()).toEqual({ status: "current", access: "view" });
      expect(h.workspace.shareView!.grantedSelector.access).toBe("view");
      expect(h.end).not.toHaveBeenCalled();
      const removed = await relay(
        request("granter", `/sync/shares/${shareId}/revoke`, { method: "POST" }),
      );
      expect(removed.status).toBe(200);
      expect(await checkAccess()).toEqual({ status: "ended" });
      expect(h.end).toHaveBeenCalledOnce();
      expect(h.workspace.shareView!.ended).toBe(true);
    } finally {
      await closeTestStorages();
    }
  });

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
  it.each(["workspace", "credentials", "close"])(
    "discards a deferred 404 after %s changes",
    async (change) => {
      const h = await harness();
      const response = deferred<{ access: "edit" | "view" }>();
      h.fetchAccess.mockReturnValueOnce(response.promise);
      const result = h.invoke(sharedViewAccessOperations.checkSharedViewAccess.channel, payload);
      await vi.waitFor(() => expect(h.fetchAccess).toHaveBeenCalledTimes(1));
      if (change === "workspace") h.retireRenderer();
      if (change === "credentials") h.cache.set({ ...credentials, token: "new-token" });
      if (change === "close") for (const close of h.closed) close();
      response.reject(new ShareUnavailableError());
      expect(await result).toEqual({ status: "unverified" });
      expect(h.end).not.toHaveBeenCalled();
      expect(h.setView).not.toHaveBeenCalled();
      expect(h.notify).not.toHaveBeenCalled();
    },
  );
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

  it("holds creation behind preflight and pins the grant before identity, refresh, activity, and projection", async () => {
    const h = await harness();
    const started = deferred();
    const held = deferred<ShareViewInfo>();
    h.fetchInfo.mockImplementation(() => {
      h.steps.push("preflight");
      started.resolve();
      return held.promise;
    });
    const result = h.invoke(sharedViewAccessOperations.openSharedView.channel, h.openPayload);
    await started.promise;
    expect(h.mkdir).not.toHaveBeenCalled();
    expect(h.registry.size).toBe(1);
    held.resolve(info);
    await expect(result).resolves.toMatchObject({
      workspace: {
        rootPath: h.openPayload.rootPath,
        shareView: { access: "edit", genericChatWritable: true, granterEmail: info.granterEmail },
      },
    });
    expect(h.steps).toEqual([
      "preflight",
      "mkdir",
      "create",
      "register",
      "pin",
      "identity",
      "pin",
      "surfaces",
      "reconcile",
      "open",
      "notify",
    ]);
    expect(h.setView).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      expect.objectContaining({
        grantedSelector: { ...info.selector, access: "view" },
        relayUrl: credentials.relayUrl,
      }),
    );
    expect(h.setView).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ grantedSelector: info.selector, relayUrl: credentials.relayUrl }),
    );
    expect(h.relayFor).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentId: expect.any(Symbol) }),
    );
    expect(h.recordIdentity).toHaveBeenCalledWith({ grantedSelector: info.selector, reach: null });
    expect(h.open).toHaveBeenCalledWith(
      expect.objectContaining({
        shareView: expect.objectContaining({ grantedSelector: info.selector }),
      }),
    );
  });

  it("rolls back a failed first refresh before opening activity", async () => {
    const h = await harness();
    h.reconcile.mockResolvedValue({ kind: "refresh", outcome: { ...outcome, status: "ended" } });
    const result = h.invoke(sharedViewAccessOperations.openSharedView.channel, h.openPayload);
    await expect(result).rejects.toThrow("ended before it could be opened");
    await expect(result).rejects.toThrow(`Files stay in ${h.openPayload.rootPath}.`);
    await expect(result).rejects.toThrow("choose another empty folder");
    expect(h.cleanup).toHaveBeenCalledWith(expect.any(String));
    expect(h.registry.size).toBe(1);
    expect(h.open).not.toHaveBeenCalled();
    expect(h.steps.indexOf("cleanup")).toBeLessThan(h.steps.indexOf("remove"));
  });

  it("retains the registered view and reports the recovery path if rollback cleanup fails", async () => {
    const h = await harness();
    h.reconcile.mockRejectedValue(new Error("pull failed"));
    h.cleanup.mockRejectedValue(new Error("folder busy"));
    const result = h.invoke(sharedViewAccessOperations.openSharedView.channel, h.openPayload);
    await expect(result).rejects.toThrow("Files stay in");
    await expect(result).rejects.toThrow(
      "choose Remove from list on its row in Manage workspaces before opening the share again",
    );
    expect(h.registry.size).toBe(2);
    expect(h.open).not.toHaveBeenCalled();
  });

  // A membership can be a large workspace. A first pull that fails keeps what
  // arrived, and opening the same folder again continues the pull.
  describe("a membership", () => {
    const member: ShareViewInfo = {
      ...info,
      subjectName: "Community",
      role: "member",
      selector: { paths: [], versionId: null, access: "comment", wholeWorkspace: true },
    };

    it("pins the role and the workspace id Members routes name", async () => {
      const h = await harness();
      h.fetchInfo.mockResolvedValue({ ...member, membersWorkspaceId: "owner-workspace" });
      await h.invoke(sharedViewAccessOperations.openSharedView.channel, h.openPayload);
      const opened = [...h.registry.values()].find((entry) => entry.workspaceId !== "existing")!;
      expect(opened.shareView).toMatchObject({
        role: "member",
        membersWorkspaceId: "owner-workspace",
      });
    });

    it("continues only its own copy: another share or account still needs an empty folder", async () => {
      const h = await harness();
      h.fetchInfo.mockResolvedValue(member);
      h.reconcile.mockRejectedValueOnce(new Error("relay went away"));
      await expect(
        h.invoke(sharedViewAccessOperations.openSharedView.channel, h.openPayload),
      ).rejects.toThrow("Try again");
      const kept = [...h.registry.values()].find((entry) => entry.workspaceId !== "existing")!;
      h.readDir.mockResolvedValue(["notes.md"]);
      kept.shareView = { ...kept.shareView!, recipientUserId: "someone-else" };
      await expect(
        h.invoke(sharedViewAccessOperations.openSharedView.channel, h.openPayload),
      ).rejects.toThrow("empty folder");
      kept.shareView = {
        ...kept.shareView,
        recipientUserId: credentials.userId,
        shareId: "another",
      };
      await expect(
        h.invoke(sharedViewAccessOperations.openSharedView.channel, h.openPayload),
      ).rejects.toThrow("empty folder");
      expect(h.createFolder).toHaveBeenCalledOnce();
    });
  });

  describe("a refresh after the owner changed this person's level", () => {
    const refresh = (h: Awaited<ReturnType<typeof harness>>, trigger?: "background" | "manual") =>
      h.invoke(sharedViewAccessOperations.refreshSharedView.channel, {
        workspaceId: "existing",
        ...(trigger ? { trigger } : {}),
      });
    const view = { paths: ["docs"], versionId: null, access: "view" as const };
    const edit = { paths: ["docs"], versionId: null, access: "edit" as const };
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

    it.each(["background", "manual"] as const)(
      "lets a %s refresh edit after an upgrade: the pin and the pull take Edit, and the identity is recorded",
      async (trigger) => {
        const { h, pinnedAtPull } = await pinnedAt("view");
        h.fetchInfo.mockResolvedValue({ ...info, selector: edit });
        await expect(refresh(h, trigger)).resolves.toMatchObject({ ok: true });
        expect(h.workspace.shareView!.grantedSelector).toEqual(edit);
        expect(h.recordIdentity).toHaveBeenCalledExactlyOnceWith({
          grantedSelector: edit,
          reach: null,
        });
        expect(pinnedAtPull).toEqual([edit]);
        expect(h.steps.indexOf("identity")).toBeLessThan(h.steps.indexOf("reconcile"));
        expect(h.narrow).not.toHaveBeenCalled();
        expect(h.surfaces).toHaveBeenCalledOnce();
        expect(h.notify).toHaveBeenLastCalledWith({
          workspaceId: "existing",
          summaryChanged: true,
        });
        expect(() => requireShareViewProposalScope(h.workspace.shareView)).not.toThrow();
      },
    );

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

    it.each([
      ["other paths", { paths: ["everything"], versionId: null, access: "edit" as const }],
      ["more paths", { paths: ["docs", "plans"], versionId: null, access: "edit" as const }],
      ["a version", { paths: ["docs"], versionId: "saved-version", access: "edit" as const }],
      ["a chat", null],
    ])("keeps a pin at View when the server states %s for the share", async (_name, selector) => {
      const { h, pinnedAtPull } = await pinnedAt("view");
      const pinned = h.workspace.shareView!.grantedSelector;
      h.fetchInfo.mockResolvedValue({ ...info, selector });
      await expect(refresh(h)).resolves.toMatchObject({ ok: true });
      expect(h.workspace.shareView!.grantedSelector).toBe(pinned);
      expect(pinnedAtPull).toEqual([view]);
      expect(h.recordIdentity).not.toHaveBeenCalled();
      expect(h.surfaces).not.toHaveBeenCalled();
    });

    it("does not take an upgrade once the relay has said the share is gone, before the copy is ended", async () => {
      const { h } = await pinnedAt("view");
      h.fetchInfo.mockResolvedValue({ ...info, selector: edit });
      const recording = deferred<{ identity: "recorded" }>();
      h.recordIdentity.mockReturnValueOnce(recording.promise);
      const ending = deferred<void>();
      h.end.mockImplementationOnce(async () => ending.promise);
      const refreshed = refresh(h);
      await vi.waitFor(() => expect(h.recordIdentity).toHaveBeenCalledOnce());
      h.fetchAccess.mockRejectedValueOnce(new ShareUnavailableError());
      const checked = h.invoke(sharedViewAccessOperations.checkSharedViewAccess.channel, {
        workspaceId: "existing",
      });
      await vi.waitFor(() => expect(h.end).toHaveBeenCalledOnce());
      recording.resolve({ identity: "recorded" });
      await refreshed;
      expect(h.workspace.shareView!.grantedSelector).toEqual(view);
      ending.resolve();
      await checked;
    });
  });

  it("rejects stale metadata before writing the grant or starting file reconciliation", async () => {
    const h = await harness();
    const started = deferred();
    const held = deferred<ShareViewInfo>();
    h.fetchInfo.mockImplementation(() => {
      started.resolve();
      return held.promise;
    });
    const result = h.invoke(sharedViewAccessOperations.refreshSharedView.channel, {
      workspaceId: "existing",
    });
    await started.promise;
    h.retireRenderer();
    held.resolve(info);
    await expect(result).rejects.toThrow();
    expect(h.setView).not.toHaveBeenCalled();
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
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

describe("background share pulls", () => {
  const channel = sharedViewAccessOperations.refreshSharedView.channel;
  const payload = { workspaceId: "existing", trigger: "background" };
  async function primed() {
    const h = await harness();
    await h.invoke(channel, { workspaceId: "existing" });
    vi.clearAllMocks();
    return h;
  }
  function noLocalWork(h: Awaited<ReturnType<typeof harness>>) {
    expect(h.workspaceOperation).not.toHaveBeenCalled();
    expect(h.registryRead).not.toHaveBeenCalled();
    for (const mock of [
      h.startup,
      h.relayFor,
      h.storeFor,
      h.status,
      h.reconcile,
      h.fetchInfo,
      h.recordIdentity,
      h.notify,
      h.setView,
      h.recordRefusal,
      h.surfaces,
      h.syncNotices,
    ])
      expect(mock).not.toHaveBeenCalled();
  }
  it("returns typed unauthorized and transient probe failures without touching local work", async () => {
    const h = await primed();
    h.probeLog.mockRejectedValueOnce(new RelayUnauthorizedError());
    await expect(h.invoke(channel, payload)).resolves.toMatchObject({
      ok: false,
      errorKind: "unauthorized",
      changedPaths: 0,
    });
    h.probeLog.mockRejectedValueOnce(new Error("offline"));
    await expect(h.invoke(channel, payload)).resolves.toMatchObject({
      ok: false,
      errorKind: "transient",
      changedPaths: 0,
    });
    noLocalWork(h);
  });
});
