import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  assertNotStateFolder,
  canonicalWorkspaceRoot,
  overlapsStateFolder,
} from "./createWorkspaceFolder";
import { createTestScratchSync } from "./testTemp";

// The refusal for a root inside the folder that holds dohc's settings.
const insideStateFolder = "is inside the folder that holds dohc's own settings";

function folder(path: string): string {
  mkdirSync(path, { recursive: true });
  return canonicalWorkspaceRoot(path);
}

describe("the state folder check", () => {
  it("refuses a root moved into the state folder, and judges each root on its own", () => {
    const scratch = createTestScratchSync("dohc-state-folder-");
    const stateDir = join(scratch, "state");
    const trip = folder(join(scratch, "Trip"));
    const inside = folder(join(stateDir, "Inside"));
    assertNotStateFolder(trip, stateDir);

    expect(overlapsStateFolder(trip, stateDir)).toBe(false);
    expect(() => assertNotStateFolder(inside, stateDir)).toThrow(insideStateFolder);
    renameSync(trip, join(stateDir, "Trip"));
    const moved = canonicalWorkspaceRoot(join(stateDir, "Trip"));
    expect(() => assertNotStateFolder(moved, stateDir)).toThrow(insideStateFolder);
  });
});
