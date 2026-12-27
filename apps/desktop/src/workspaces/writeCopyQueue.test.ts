import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { outsideWriteCopies } from "./outsideWriteCopies";
import { protectedWriteCopies } from "./protectedWriteCopies";
import { createTestScratch } from "./testTemp";
import { readLocalStateFrom } from "./workspaceLocalState";

it.each([
  ["protected", protectedWriteCopies],
  ["outside", outsideWriteCopies],
] as const)(
  "%s copies wait once for an opening workspace and keep later requests queued",
  async (_, create) => {
    const workspace = { workspaceId: "copy", rootPath: await createTestScratch("copy-queue-") };
    await mkdir(join(workspace.rootPath, ".dohc", "local"), { recursive: true });
    const copies = create(workspace);
    const waiting = Promise.withResolvers<void>();
    const opening = Promise.withResolvers<void>();
    const ready = { localStateReady: true };
    const currentBinding = vi.fn((): typeof ready | null => null);
    readLocalStateFrom({
      currentBinding,
      openInProgress: () => {
        waiting.resolve();
        return opening.promise;
      },
      localStateOpenAt: async () => null,
    });
    onTestFinished(() => readLocalStateFrom(null));

    const first = copies.list();
    const next = copies.list();
    await waiting.promise;
    expect(currentBinding).toHaveBeenCalledTimes(1);

    // A separate instance runs immediately, and this refusal needs no wait.
    currentBinding.mockReturnValueOnce({ localStateReady: false });
    await expect(create(workspace).list()).rejects.toMatchObject({ refusal: "not-excluded" });

    // The retry still finds no open. Only the queued request sees a ready binding.
    currentBinding.mockReturnValueOnce(null).mockReturnValue(ready);
    opening.resolve();
    await expect(first).rejects.toMatchObject({ refusal: "not-opened" });
    await expect(next).resolves.toEqual([]);
    expect(currentBinding).toHaveBeenCalledWith(workspace);
  },
);
