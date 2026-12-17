import { describe, expect, it, vi } from "vitest";
import { createExactRendererWorkspaceReferenceOwner } from "./exactRendererWorkspaceReference";

interface TestOperation {
  workspace: {
    workspaceId: string;
    attachmentId: symbol;
    rootPath: string;
  };
  session: { generation: number };
}

describe("exact renderer workspace references", () => {
  it("refuses a modal result after the renderer switches to a successor binding", async () => {
    const attachmentA = Symbol("A");
    let operation: TestOperation = {
      workspace: {
        workspaceId: "workspace",
        attachmentId: attachmentA,
        rootPath: "C:/canonical-a",
      },
      session: { generation: 1 },
    };
    const references = createExactRendererWorkspaceReferenceOwner(
      async (_sender: object, workspaceId: string, message: string, work) => {
        if (workspaceId !== operation.workspace.workspaceId) {
          throw new Error(message);
        }
        return await work(operation);
      },
    );
    const sender = {};
    const reference = await references.capture(sender, "workspace", "stale");
    operation = {
      workspace: {
        workspaceId: "workspace",
        attachmentId: Symbol("B"),
        rootPath: "D:/canonical-b",
      },
      session: { generation: 2 },
    };
    const effect = vi.fn();

    await expect(references.withReference(sender, reference, "stale", effect)).rejects.toThrow(
      "stale",
    );
    expect(effect).not.toHaveBeenCalled();
  });

  it("refuses a modal result after the renderer generation retires", async () => {
    const attachmentId = Symbol("attachment");
    const operation: TestOperation = {
      workspace: {
        workspaceId: "workspace",
        attachmentId,
        rootPath: "C:/canonical",
      },
      session: { generation: 1 },
    };
    const references = createExactRendererWorkspaceReferenceOwner(
      async (_sender: object, _workspaceId: string, _message: string, work) =>
        await work(operation),
    );
    const sender = {};
    const reference = await references.capture(sender, "workspace", "stale");
    operation.session = { generation: 2 };
    const effect = vi.fn();

    await expect(references.withReference(sender, reference, "stale", effect)).rejects.toThrow(
      "stale",
    );
    expect(effect).not.toHaveBeenCalled();
  });
});
