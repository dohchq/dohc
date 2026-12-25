import { describe, expect, it, vi } from "vitest";
import { createExactMountOperationRunner } from "./exactMountOperation";

function harness() {
  const workspace = {
    workspaceId: "workspace",
    attachmentId: Symbol("attachment"),
  };
  const assertCurrent = vi.fn();
  const operation = { workspace, assertCurrent };
  const withOperation = async <Result>(
    _workspaceId: string,
    run: (current: typeof operation) => Promise<Result>,
  ) => {
    return run(operation);
  };
  const engineReady = vi.fn(async (): Promise<void> => {});
  const run = createExactMountOperationRunner<typeof workspace, typeof operation>({
    withOperation,
    engineReady,
  });
  const input = { workspace, assertCurrent: vi.fn() };
  const mutate = vi.fn(async () => "mounted");
  return {
    workspace,
    input,
    run,
    mutate,
    engineReady,
  };
}

describe("exact mount operations", () => {
  it("refuses a replaced attachment before engine startup and storage", async () => {
    const h = harness();
    await expect(
      h.run(
        {
          ...h.input,
          workspace: Object.assign({}, h.workspace, {
            attachmentId: Symbol("old"),
          }),
        },
        h.mutate,
      ),
    ).rejects.toThrow("This workspace was closed. Open it again.");
    expect(h.engineReady).not.toHaveBeenCalled();
    expect(h.mutate).not.toHaveBeenCalled();
  });
});
