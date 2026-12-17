import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CAPABILITIES } from "@dohc/workspace-contracts/capabilities";
import { describe, expect, it, vi } from "vitest";
import { workspaceTrustOperations } from "./bridgeContract";
import { restrictFailure, workspaceTrustHandlers } from "./workspaceTrustIpc";
import { createTestScratch } from "../workspaces/testTemp";
import { createWorkspaceTrust, folderIdentity } from "../workspaces/workspaceTrust";

type Event = { windowId: number };

async function harness(
  input: {
    answer?: boolean;
    sharedView?: boolean;
    failWrites?: { value: boolean };
    stopAgents?: (workspaceId: string) => Promise<void>;
    onAsk?: (workspaceId: string) => void;
    onChange?: (workspaceId: string, trusted: boolean) => void;
    asked?: Set<string>;
    writeGate?: { hold: (() => Promise<void>) | null };
  } = {},
) {
  const scratch = await createTestScratch("workspace-trust-ipc-");
  const rootPath = join(scratch, "trip");
  await mkdir(rootPath);
  const workspace = { workspaceId: "trip", rootPath };
  const file = join(scratch, "profile", "workspace-trust.json");
  const trust = createWorkspaceTrust({
    file,
    ...(input.onChange ? { onChange: input.onChange } : {}),
    writeText: async (path, text) => {
      await input.writeGate?.hold?.();
      if (input.failWrites?.value) throw new Error("disk full");
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, text);
    },
  });
  let current = true;
  const operation = {
    workspace,
    assertCurrent: () => {
      if (!current) throw new Error("Open this workspace to trust it.");
    },
  };
  const confirm = vi.fn(
    async (_event: Event, _workspace: typeof workspace) => input.answer ?? false,
  );
  const notified: Array<[string, boolean]> = [];
  const handlers = workspaceTrustHandlers<Event, typeof operation>({
    trust,
    identify: folderIdentity,
    isSharedView: () => input.sharedView ?? false,
    confirm,
    stopAgents: input.stopAgents ?? (async () => undefined),
    ...(input.onAsk || input.asked
      ? {
          onAsk: (workspaceId: string) => {
            input.asked?.add(workspaceId);
            input.onAsk?.(workspaceId);
          },
        }
      : {}),
    ...(input.asked ? { wasAsked: (workspaceId: string) => input.asked!.has(workspaceId) } : {}),
    notifyChanged: (workspaceId, trusted) => {
      notified.push([workspaceId, trusted]);
    },
  });
  const context = { event: { windowId: 1 }, operation };
  const payload = { workspaceId: "trip" };
  return {
    trust,
    file,
    scratch,
    workspace,
    confirm,
    notified,
    context,
    leave: () => {
      current = false;
    },
    read: () => handlers.readWorkspaceTrust(payload, context),
    request: () => handlers.requestWorkspaceTrust(payload, context),
    // As the renderer asks after a send whose agent Restricted Mode holds.
    requestAutomatic: () =>
      handlers.requestWorkspaceTrust({ ...payload, automatic: true }, context),
    restrict: () => handlers.restrictWorkspace(payload, context),
  };
}

describe("main's workspace trust operations", () => {
  it("trusts only the folder the person was asked about, not one put at its path while the dialog was open", async () => {
    const h = await harness();
    h.confirm.mockImplementation(async () => {
      await rename(h.workspace.rootPath, join(h.scratch, "asked-about"));
      await mkdir(h.workspace.rootPath);
      return true;
    });
    await expect(h.request()).resolves.toEqual({ workspaceId: "trip", trusted: false });
    expect(await h.trust.isTrusted(h.workspace)).toBe(false);
    expect(h.notified).toEqual([]);
  });

  it("reports an agent stop that failed, keeps the workspace restricted, and stops it on Try again", async () => {
    let failStop = true;
    const stopAgents = vi.fn(async () => {
      if (failStop) throw new Error("access denied");
    });
    const h = await harness({ answer: true, stopAgents });
    await h.request();

    await expect(h.restrict()).rejects.toThrow(restrictFailure(true, false)!);
    expect(await h.trust.isTrusted(h.workspace)).toBe(false);
    expect(h.notified.at(-1)).toEqual(["trip", false]);

    failStop = false;
    await expect(h.restrict()).resolves.toEqual({ workspaceId: "trip", trusted: false });
    expect(stopAgents).toHaveBeenCalledTimes(2);
    expect(stopAgents).toHaveBeenCalledWith("trip");
  });

  it("trusts a workspace only when the person chooses Trust workspace in main's dialog", async () => {
    const stay = await harness({ answer: false });
    await expect(stay.request()).resolves.toEqual({ workspaceId: "trip", trusted: false });
    expect(stay.confirm).toHaveBeenCalledWith({ windowId: 1 }, stay.workspace);
    await expect(stay.read()).resolves.toEqual({ workspaceId: "trip", trusted: false });
    expect(stay.notified).toEqual([]);

    const trust = await harness({ answer: true });
    await expect(trust.request()).resolves.toEqual({ workspaceId: "trip", trusted: true });
    await expect(trust.read()).resolves.toEqual({ workspaceId: "trip", trusted: true });
    expect(trust.notified).toEqual([["trip", true]]);
    await trust.request();
    expect(trust.confirm).toHaveBeenCalledTimes(1);
  });

  it("gives a renderer no way to answer: every request payload carries only the workspace", () => {
    for (const row of Object.values(workspaceTrustOperations)) {
      expect(row.payload.parse({ workspaceId: "trip", trusted: true })).toEqual({
        workspaceId: "trip",
      });
    }
    for (const id of [
      "workspace.trust.read",
      "workspace.trust.request",
      "workspace.trust.restrict",
    ] as const) {
      const { mcp } = CAPABILITIES[id];
      expect([...mcp.owner, ...mcp.view, ...mcp.comment, ...mcp.edit]).toEqual([]);
    }
  });

  it("keeps a shared view restricted without asking", async () => {
    const h = await harness({ answer: true, sharedView: true });
    await expect(h.request()).rejects.toThrow("static preview only");
    expect(h.confirm).not.toHaveBeenCalled();
    await expect(h.read()).resolves.toMatchObject({ trusted: false });
  });

  it("does not trust a workspace the window left while the dialog was open", async () => {
    const h = await harness();
    h.confirm.mockImplementation(async () => {
      h.leave();
      return true;
    });
    await expect(h.request()).rejects.toThrow("Open this workspace");
    expect(await h.trust.isTrusted(h.workspace)).toBe(false);
  });

  it("stops the workspace's running agents and saves revocation when turning Restricted Mode back on", async () => {
    const failWrites = { value: false };
    let failAgents = false;
    const stopAgents = vi.fn(async () => {
      if (failAgents) throw new Error("agent busy");
    });
    const h = await harness({ answer: true, stopAgents, failWrites });
    await h.request();

    await expect(h.restrict()).resolves.toEqual({ workspaceId: "trip", trusted: false });

    expect(stopAgents).toHaveBeenCalledTimes(1);
    expect(stopAgents).toHaveBeenCalledWith("trip");
    expect(await h.trust.isTrusted(h.workspace)).toBe(false);
    expect(h.notified).toEqual([
      ["trip", true],
      ["trip", false],
    ]);

    await h.request();
    failWrites.value = true;
    await expect(h.restrict()).rejects.toThrow(
      "dohc could not save Restricted Mode. Try again before you quit dohc, or this workspace will be trusted again after a restart.",
    );
    expect(await h.trust.isTrusted(h.workspace)).toBe(false);

    failWrites.value = false;
    await h.request();
    failWrites.value = true;
    failAgents = true;
    await expect(h.restrict()).rejects.toThrow(
      "An agent in this workspace is still running, and dohc could not save Restricted Mode. Try again before you quit dohc, or this workspace will be trusted again after a restart.",
    );
    expect(restrictFailure(true, true)).toBe(
      "An agent in this workspace is still running, and dohc could not save Restricted Mode. Try again before you quit dohc, or this workspace will be trusted again after a restart.",
    );
  });
});
