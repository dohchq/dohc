import { describe, expect, it, vi } from "vitest";
import { createExactMountOperationRunner } from "./exactMountOperation";

function harness() {
  const workspace = {
    workspaceId: "workspace",
    attachmentId: Symbol("attachment"),
  };
  const assertCurrent = vi.fn();
  const operation = { workspace, assertCurrent };
  const acquired = vi.fn();
  const withOperation = async <Result>(
    _workspaceId: string,
    run: (current: typeof operation) => Promise<Result>,
  ) => {
    acquired();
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
    withOperation: acquired,
    engineReady,
    assertCurrent,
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

  it("checks assertCurrent after engine startup before mutation", async () => {
    const h = harness();
    const started = Promise.withResolvers<void>();
    h.engineReady.mockReturnValue(started.promise);
    const result = h.run(h.input, h.mutate);
    h.assertCurrent.mockImplementation(() => {
      throw new Error("retired");
    });
    started.resolve();
    await expect(result).rejects.toThrow("retired");
    expect(h.mutate).not.toHaveBeenCalled();
  });
});
