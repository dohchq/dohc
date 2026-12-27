import { describe, expect, it, vi } from "vitest";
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
}

function harness() {
  const trace: string[] = [];
  const workspace: TestWorkspace = {
    workspaceId: "workspace-1",
  };
  let activeWorkspaceId: string | undefined = workspace.workspaceId;
  const list = vi.fn();
  const get = vi.fn();
  const dependencies: SitesIpcDependencies<TestEvent, TestSender, TestWorkspace> = {
    authority: {
      requireTrustedSender(event) {
        trace.push("trust");
        if (!event.trusted) throw new Error("Untrusted renderer.");
        return { senderId: event.senderId };
      },
      withActiveWorkspace(sender, workspaceId, _subject, work) {
        trace.push(`authorize:${sender.senderId}:${workspaceId}`);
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
});
