import { describe, expect, it, vi } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createJoinedWorkspaceRunner } from "./createJoinedWorkspace";
import { canonicalWorkspaceRoot, createWorkspaceFolder } from "./createWorkspaceFolder";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import { createTestScratch } from "./testTemp";
import type { RegistryEntry } from "./registryStore";

const createRealFolder = async (input: {
  rootPath: string;
  workspaceId: string;
  kind: "personal";
}) =>
  createWorkspaceFolder({
    ...input,
    homeDir: await createTestScratch("dohc-join-home-"),
    stateDir: await createTestScratch("dohc-join-state-"),
    computer: { installId: "install-here", label: "This Mac" },
  });

function harness(rootPath: string) {
  const registry = new Map<string, RegistryEntry>();
  const authorities = createWorkspaceAuthorityOwner<RegistryEntry, object>({
    findWorkspace: (id) => registry.get(id) ?? null,
    canonicalizeRoot: (path) => path,
    createState: () => ({}),
  });
  const workspace: RegistryEntry = {
    workspaceId: "joined",
    rootPath,
    kind: "personal",
    mode: "local-first",
  };
  const cleanup = vi.fn(async () => {});
  const run = createJoinedWorkspaceRunner({
    canonicalizeRoot: canonicalWorkspaceRoot,
    reserve: (input) => authorities.reserveBinding(input),
    createFolder: createRealFolder,
    register: (reservation, entry) =>
      authorities.registerReservedBinding(reservation, entry, {
        persist: () => {
          registry.set(entry.workspaceId, entry);
        },
        rollback: () => {
          registry.delete(entry.workspaceId);
        },
      }),
    remove: (binding, finalize) =>
      authorities.retireBinding(binding, {
        finalize,
        removeBinding: () => {
          registry.delete(binding.workspaceId);
        },
      }),
    release: (reservation, finalize) => authorities.releaseReservation(reservation, finalize),
    closeRelay: cleanup,
    rollbackComplete: vi.fn(),
    unkeptTyping: async () => [],
    logError: vi.fn(),
  });
  const input = {
    ...workspace,
    populate: async () => {},
    rollbackLabel: "join",
    cleanupFailureMessage: "cleanup failed",
    failure: () => new Error("download failed"),
  };
  return { run, input, registry, cleanup };
}

describe("joined workspace creation", () => {
  it("preserves files added while a join downloads and permits retry in another empty folder", async () => {
    const root = await createTestScratch("dohc-join-preserve-");
    const h = harness(root);
    const entered = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    const fail = async () => {
      entered.resolve();
      await resumed.promise;
      throw new Error("download interrupted");
    };
    const result = h.run({ ...h.input, populate: fail });
    const refusal = expect(result).rejects.toThrow("download failed");
    await entered.promise;
    const manifest = await readFile(join(root, ".dohc", "manifest.json"), "utf8");
    await writeFile(join(root, "local-work.md"), "unsynced local work");
    await writeFile(join(root, "partial.md"), "downloaded before interruption");
    resumed.resolve();
    await refusal;

    expect(await readFile(join(root, "local-work.md"), "utf8")).toBe("unsynced local work");
    expect(await readFile(join(root, "partial.md"), "utf8")).toBe("downloaded before interruption");
    expect(await readFile(join(root, ".dohc", "manifest.json"), "utf8")).toBe(manifest);
    expect(h.registry.size).toBe(0);
    expect(h.cleanup).toHaveBeenCalledWith("joined");

    const retryRoot = await createTestScratch("dohc-join-retry-");
    await expect(h.run({ ...h.input, rootPath: retryRoot })).resolves.toMatchObject({
      rootPath: canonicalWorkspaceRoot(retryRoot),
    });
    expect(h.registry.get("joined")?.rootPath).toBe(canonicalWorkspaceRoot(retryRoot));
    expect(await readFile(join(root, "local-work.md"), "utf8")).toBe("unsynced local work");
  });
});
