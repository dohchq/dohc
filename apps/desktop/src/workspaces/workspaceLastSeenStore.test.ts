import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compactLastSeenCursor,
  markObjectSeen,
  markWorkspaceSeen,
} from "@dohc/workspace-contracts/last-seen";
import { fakeLocalStateOpens } from "../testing/preparedLocalState";
import { createTestScratch } from "./testTemp";
import {
  MAX_LAST_SEEN_FILE_BYTES,
  lastSeenActorKey,
  readWorkspaceLastSeen,
  updateWorkspaceLastSeen,
} from "./workspaceLastSeenStore";
import { LocalStateUnavailableError } from "./workspaceLocalState";

const engine = fakeLocalStateOpens();
let count = 0;

async function openedWorkspace() {
  count += 1;
  const workspace = {
    workspaceId: `last-seen-${count}`,
    rootPath: await createTestScratch("dohc-last-seen-"),
  };
  await engine.open(workspace);
  return workspace;
}

describe("workspaceLastSeenStore", () => {
  it("persists per-actor cursors atomically in .dohc/local/last-seen.json and isolates accounts", async () => {
    const workspace = await openedWorkspace();
    const alice = lastSeenActorKey({ serverUrl: "https://drive.dohc.app/", userId: "alice" });
    const bob = lastSeenActorKey({ serverUrl: "https://drive.dohc.app", userId: "bob" });
    const otherServerAlice = lastSeenActorKey({
      serverUrl: "https://self.example.com",
      userId: "alice",
    });

    expect(await readWorkspaceLastSeen(workspace.rootPath, alice)).toBeNull();

    const first = await updateWorkspaceLastSeen(workspace, alice, () =>
      markObjectSeen(markWorkspaceSeen(null, 1_000), "file:notes/plan.md", 1_500),
    );
    expect(first.changed).toBe(true);
    const repeat = await updateWorkspaceLastSeen(workspace, alice, (prev) => prev);
    expect(repeat.changed).toBe(false);

    await updateWorkspaceLastSeen(workspace, bob, () => markWorkspaceSeen(null, 2_000));
    await updateWorkspaceLastSeen(workspace, otherServerAlice, () =>
      markWorkspaceSeen(null, 3_000),
    );

    expect(await readWorkspaceLastSeen(workspace.rootPath, alice)).toEqual({
      version: 1,
      workspaceSeenAtMs: 1_000,
      objects: { "file:notes/plan.md": 1_500 },
    });
    expect(await readWorkspaceLastSeen(workspace.rootPath, bob)).toEqual({
      version: 1,
      workspaceSeenAtMs: 2_000,
      objects: {},
    });
    expect(await readWorkspaceLastSeen(workspace.rootPath, otherServerAlice)).toEqual({
      version: 1,
      workspaceSeenAtMs: 3_000,
      objects: {},
    });
    expect(await readWorkspaceLastSeen(workspace.rootPath, "local")).toBeNull();

    const raw = await readFile(
      join(workspace.rootPath, ".dohc", "local", "last-seen.json"),
      "utf8",
    );
    expect(raw.endsWith("\n")).toBe(true);
  });

  it("recovers cleanly from a corrupt file", async () => {
    const workspace = await openedWorkspace();
    await writeFile(join(workspace.rootPath, ".dohc", "local", "last-seen.json"), "{broken json");
    expect(await readWorkspaceLastSeen(workspace.rootPath, "local")).toBeNull();
  });

  it("prunes oldest other actors so last-seen.json never exceeds MAX_LAST_SEEN_FILE_BYTES", async () => {
    const workspace = await openedWorkspace();
    const makeLargeCursor = (baseTs: number) => {
      const entries: [string, number][] = [];
      for (let i = 0; i < 60; i += 1) {
        entries.push([`file:${"segment/".repeat(55)}file-${i}.md`, baseTs + i + 1]);
      }
      return compactLastSeenCursor(baseTs, entries);
    };
    const actors = Array.from({ length: 6 }, (_, idx) =>
      lastSeenActorKey({ serverUrl: "https://drive.dohc.app", userId: `user-${idx}` }),
    );
    for (let i = 0; i < actors.length; i += 1) {
      await updateWorkspaceLastSeen(workspace, actors[i]!, () => makeLargeCursor((i + 1) * 10_000));
    }

    const filePath = join(workspace.rootPath, ".dohc", "local", "last-seen.json");
    const info = await stat(filePath);
    expect(info.size).toBeLessThanOrEqual(MAX_LAST_SEEN_FILE_BYTES);

    // The newest actor and at least one other recent actor survive; the oldest was evicted.
    expect(await readWorkspaceLastSeen(workspace.rootPath, actors[5]!)).not.toBeNull();
    expect(await readWorkspaceLastSeen(workspace.rootPath, actors[4]!)).not.toBeNull();
    expect(await readWorkspaceLastSeen(workspace.rootPath, actors[0]!)).toBeNull();
  });

  it("refuses writes when .dohc/local has not been opened by the engine", async () => {
    const workspace = {
      workspaceId: "unopened-ws",
      rootPath: await createTestScratch("dohc-last-seen-unopened-"),
    };
    await expect(
      updateWorkspaceLastSeen(workspace, "local", () => markWorkspaceSeen(null, 1_000)),
    ).rejects.toBeInstanceOf(LocalStateUnavailableError);
  });
});
