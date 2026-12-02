import { describe, expect, it, vi } from "vitest";
import type { SitePackageInfo } from "../workspaces/sitePackage";
import type { SitePreviewMode } from "./bridgeContract";
import { createSitesIpcHandlers, type SitesIpcDependencies } from "./sitesIpc";

interface TestEvent {
  trusted: boolean;
  senderId: number;
}

interface TestSender {
  senderId: number;
}

interface TestWorkspace {
  workspaceId: string;
  ownerMarker: "canonical";
}

function harness() {
  const trace: string[] = [];
  const subjects: string[] = [];
  const workspace: TestWorkspace = {
    workspaceId: "workspace-1",
    ownerMarker: "canonical",
  };
  let activeWorkspaceId: string | undefined = workspace.workspaceId;
  const list = vi.fn(async (authorized: TestWorkspace) => {
    trace.push(`list:${authorized.ownerMarker}`);
    return [] as SitePackageInfo[];
  });
  const get = vi.fn(
    async (
      authorized: TestWorkspace,
      path: string,
      _effectiveMode: SitePreviewMode | null | undefined,
    ): Promise<SitePackageInfo | null> => {
      trace.push(`get:${authorized.ownerMarker}:${path}`);
      return null;
    },
  );
  const dependencies: SitesIpcDependencies<TestEvent, TestSender, TestWorkspace> = {
    authority: {
      requireTrustedSender(event) {
        trace.push("trust");
        if (!event.trusted) throw new Error("Untrusted renderer.");
        return { senderId: event.senderId };
      },
      withActiveWorkspace(sender, workspaceId, subject, work) {
        trace.push(`authorize:${sender.senderId}:${workspaceId}`);
        subjects.push(subject);
        if (workspaceId !== workspace.workspaceId) {
          throw new Error("This workspace is not open. Open it again.");
        }
        if (activeWorkspaceId !== workspaceId) {
          throw new Error("The apps request does not target the active workspace.");
        }
        return work(workspace);
      },
    },
    catalog: { list, get },
  };
  return {
    trace,
    subjects,
    workspace,
    list,
    get,
    handlers: createSitesIpcHandlers(dependencies),
    setActiveWorkspaceId(value: string | undefined) {
      activeWorkspaceId = value;
    },
  };
}

const trustedEvent: TestEvent = { trusted: true, senderId: 7 };

describe("sites IPC handlers", () => {
  it("rejects an untrusted sender before parsing or reading", async () => {
    const { handlers, trace, list } = harness();

    await expect(handlers.listSites({ trusted: false, senderId: 7 }, null)).rejects.toThrow(
      "Untrusted renderer.",
    );

    expect(trace).toEqual(["trust"]);
    expect(list).not.toHaveBeenCalled();
  });

  it("rejects malformed input before workspace authorization or reads", async () => {
    const { handlers, trace, list } = harness();

    await expect(handlers.listSites(trustedEvent, { workspaceId: "" })).rejects.toThrow();

    expect(trace).toEqual(["trust"]);
    expect(list).not.toHaveBeenCalled();
  });

  it("rejects unknown and inactive workspaces before owner catalog reads", async () => {
    const unknown = harness();
    await expect(
      unknown.handlers.listSites(trustedEvent, {
        workspaceId: "workspace-missing",
      }),
    ).rejects.toThrow("This workspace is not open. Open it again.");
    expect(unknown.list).not.toHaveBeenCalled();

    const inactive = harness();
    inactive.setActiveWorkspaceId("workspace-2");
    await expect(
      inactive.handlers.getSitePackage(trustedEvent, {
        workspaceId: "workspace-1",
        path: "site",
      }),
    ).rejects.toThrow(/active workspace/i);
    expect(inactive.get).not.toHaveBeenCalled();
  });

  it("passes the authorized workspace to the owner catalog", async () => {
    const test = harness();

    await expect(
      test.handlers.listSites(trustedEvent, {
        workspaceId: "workspace-1",
      }),
    ).resolves.toEqual({ sites: [] });

    expect(test.list).toHaveBeenCalledWith(test.workspace);
    expect(test.trace).toEqual(["trust", "authorize:7:workspace-1", "list:canonical"]);
    expect(test.subjects).toEqual(["apps request"]);
  });

  it("passes the authorized workspace and requested site to the owner catalog", async () => {
    const test = harness();

    await expect(
      test.handlers.getSitePackage(trustedEvent, {
        workspaceId: "workspace-1",
        path: "clients/acme/site",
        effectivePreviewMode: "build",
      }),
    ).resolves.toBeNull();

    expect(test.get).toHaveBeenCalledWith(test.workspace, "clients/acme/site", "build");
    expect(test.trace).toEqual([
      "trust",
      "authorize:7:workspace-1",
      "get:canonical:clients/acme/site",
    ]);
  });

  it("does not replace an owner catalog failure with an empty result", async () => {
    const listTest = harness();
    listTest.list.mockRejectedValueOnce(new Error("Canonical owner unavailable."));
    await expect(
      listTest.handlers.listSites(trustedEvent, {
        workspaceId: "workspace-1",
      }),
    ).rejects.toThrow("Canonical owner unavailable.");

    const getTest = harness();
    getTest.get.mockRejectedValueOnce(new Error("Canonical owner unavailable."));
    await expect(
      getTest.handlers.getSitePackage(trustedEvent, {
        workspaceId: "workspace-1",
        path: "site",
      }),
    ).rejects.toThrow("Canonical owner unavailable.");
  });

  it("forwards every effective preview mode exactly", async () => {
    for (const mode of ["static", "dev", "build", null, undefined] as const) {
      const test = harness();
      await test.handlers.getSitePackage(trustedEvent, {
        workspaceId: "workspace-1",
        path: "site",
        ...(mode === undefined ? {} : { effectivePreviewMode: mode }),
      });
      expect(test.get).toHaveBeenCalledWith(test.workspace, "site", mode);
    }
  });

  it("validates both results at the IPC boundary", async () => {
    const listTest = harness();
    listTest.list.mockResolvedValueOnce([{} as SitePackageInfo]);
    await expect(
      listTest.handlers.listSites(trustedEvent, {
        workspaceId: "workspace-1",
      }),
    ).rejects.toThrow();

    const getTest = harness();
    getTest.get.mockResolvedValueOnce({} as SitePackageInfo);
    await expect(
      getTest.handlers.getSitePackage(trustedEvent, {
        workspaceId: "workspace-1",
        path: "site",
      }),
    ).rejects.toThrow();
  });

  it("forwards includeDeclaredCollections only when requested and enforces expectedVersionId under withVersionLock", async () => {
    let activeVersionId: string | null = "ver-1";
    const test = harness();
    const lockCalls: Array<string | null> = [];
    const handlers = createSitesIpcHandlers<TestEvent, TestSender, TestWorkspace>({
      authority: {
        requireTrustedSender: (event) => ({ senderId: event.senderId }),
        withActiveWorkspace: (_sender, _workspaceId, _subject, work) => work(test.workspace),
      },
      catalog: { list: test.list, get: test.get },
      withVersionLock: async (_ws, work) => {
        lockCalls.push(activeVersionId);
        return await work(activeVersionId);
      },
    });

    await handlers.getSitePackage(trustedEvent, {
      workspaceId: "workspace-1",
      path: "money",
      includeDeclaredCollections: true,
      expectedVersionId: "ver-1",
    });
    expect(lockCalls).toEqual(["ver-1"]);
    expect(test.get).toHaveBeenCalledWith(test.workspace, "money", undefined, {
      includeDeclaredCollections: true,
    });

    test.get.mockClear();
    activeVersionId = "ver-2";
    await expect(
      handlers.getSitePackage(trustedEvent, {
        workspaceId: "workspace-1",
        path: "money",
        includeDeclaredCollections: true,
        expectedVersionId: "ver-1",
      }),
    ).resolves.toBeNull();
    expect(test.get).not.toHaveBeenCalled();
  });
});
