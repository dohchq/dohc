import { describe, expect, it, vi } from "vitest";
import { createWorkspaceAuthorityOwner } from "../workspaces/workspaceAuthorityOwner";
import { createRendererWorkspaceOperationRunner } from "./rendererWorkspaceOperation";
import { deferred } from "../testing/deferred";

interface TestWorkspace {
  workspaceId: string;
  attachmentId: symbol;
  rootPath: string;
}

interface TestSession {
  workspaceId: string;
  attachmentId: symbol;
  generation: number;
  isCurrent(): boolean;
}

describe("renderer workspace operation runner", () => {
  it("rejects finished renderer work after its physical attachment retires", async () => {
    const owner = createWorkspaceAuthorityOwner({
      findWorkspace: () => ({
        workspaceId: "workspace",
        rootPath: "C:/workspace",
      }),
      canonicalizeRoot: (rootPath: string) => rootPath,
      createState: () => ({}),
    });
    const binding = owner.currentBinding("workspace");
    const session: TestSession = {
      workspaceId: "workspace",
      attachmentId: binding.attachmentId,
      generation: 1,
      isCurrent: () => true,
    };
    const run = createRendererWorkspaceOperationRunner<
      object,
      TestWorkspace,
      Record<string, never>,
      TestSession
    >({
      currentSession: () => session,
      withPhysicalOperation: (workspaceId, work) => owner.withOperation(workspaceId, work),
    });
    const entered = deferred();
    const resume = deferred();
    const pending = run({}, "workspace", "inactive", async () => {
      entered.resolve();
      await resume.promise;
      return "finished";
    });

    await entered.promise;
    const retiring = owner.retireBinding(binding, { removeBinding() {} });
    try {
      resume.resolve();
      await expect(pending).rejects.toThrow("This workspace was closed. Open it again.");
      await retiring;
    } finally {
      resume.resolve();
      await owner.close();
    }
  });

  it("rejects an old same-id renderer after attachment replacement", async () => {
    const oldAttachment = Symbol("old");
    const currentAttachment = Symbol("current");
    const session = {
      workspaceId: "workspace",
      attachmentId: oldAttachment,
      generation: 1,
      isCurrent: () => true,
    };
    const run = createRendererWorkspaceOperationRunner<
      object,
      TestWorkspace,
      Record<string, never>,
      TestSession
    >({
      currentSession: () => session,
      withPhysicalOperation: async (_workspaceId: string, work) =>
        await work({
          workspace: {
            workspaceId: "workspace",
            attachmentId: currentAttachment,
            rootPath: "D:/replacement",
          },
          state: {},
          signal: new AbortController().signal,
          assertCurrent: () => undefined,
        }),
    });
    const effect = vi.fn();

    await expect(run({}, "workspace", "inactive", effect)).rejects.toThrow("inactive");
    expect(effect).not.toHaveBeenCalled();
  });
});
