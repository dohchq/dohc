import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { markObjectSeen, markWorkspaceSeen } from "@dohc/workspace-contracts/last-seen";
import { fakeLocalStateOpens } from "../testing/preparedLocalState";
import { createTestScratch } from "./testTemp";
import {
  MAX_STORED_LAST_SEEN_ACTORS,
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

    await updateWorkspaceLastSeen(workspace, alice, () =>
      markObjectSeen(markWorkspaceSeen(null, 1_000), "file:notes/plan.md", 1_500),
    );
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

  it("recovers cleanly from a corrupt file and bounds actor count", async () => {
    const workspace = await openedWorkspace();
    await writeFile(join(workspace.rootPath, ".dohc", "local", "last-seen.json"), "{broken json");
    expect(await readWorkspaceLastSeen(workspace.rootPath, "local")).toBeNull();

    for (let i = 0; i < MAX_STORED_LAST_SEEN_ACTORS + 4; i += 1) {
      await updateWorkspaceLastSeen(workspace, `https://s.test\0user-${i}`, () =>
        markWorkspaceSeen(null, 1_000 + i),
      );
    }
    const raw = JSON.parse(
      await readFile(join(workspace.rootPath, ".dohc", "local", "last-seen.json"), "utf8"),
    ) as { byActor: Record<string, unknown> };
    expect(Object.keys(raw.byActor).length).toBe(MAX_STORED_LAST_SEEN_ACTORS);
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
