import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const realpaths = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const realpathSync = Object.assign(
    (...args: Parameters<typeof fs.realpathSync>) => fs.realpathSync(...args),
    {
      native: (...args: Parameters<typeof fs.realpathSync.native>) => {
        realpaths.count += 1;
        return fs.realpathSync.native(...args);
      },
    },
  );
  return { ...fs, default: { ...fs, realpathSync }, realpathSync };
});

const { assertNotStateFolder, canonicalWorkspaceRoot, overlapsStateFolder } =
  await import("./createWorkspaceFolder");

// The refusal for a root inside the folder that holds dohc's settings.
const insideStateFolder = "is inside the folder that holds dohc's own settings";

let scratch: string;

function folder(name: string): string {
  const path = join(scratch, name);
  mkdirSync(path, { recursive: true });
  return canonicalWorkspaceRoot(path);
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "dohc-state-folder-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("the state folder check", () => {
  it("refuses a root moved into the state folder, and judges each root on its own", () => {
    const stateDir = join(scratch, "state");
    mkdirSync(stateDir);
    const trip = folder("Trip");
    const inside = folder("state/Inside");
    assertNotStateFolder(trip, stateDir);

    for (let round = 0; round < 3; round += 1) {
      expect(overlapsStateFolder(trip, stateDir)).toBe(false);
      expect(() => assertNotStateFolder(inside, stateDir)).toThrow(insideStateFolder);
    }
    renameSync(trip, join(stateDir, "Trip"));
    const moved = canonicalWorkspaceRoot(join(stateDir, "Trip"));
    expect(() => assertNotStateFolder(moved, stateDir)).toThrow(insideStateFolder);
  });
});
