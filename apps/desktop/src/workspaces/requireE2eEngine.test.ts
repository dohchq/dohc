import { mkdirSync, symlinkSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { requireE2eEngine } from "../../scripts/require-e2e-engine.mjs";

import { createTestScratchSync } from "./testTemp";
// The guard that keeps a fresh checkout from running the whole e2e suite
// against an app that cannot launch (every spec failing inside
// electron.launch, with the real cause buried in Playwright's log).

describe("requireE2eEngine", () => {
  it("refuses with the build command when no daemon exists anywhere", () => {
    const root = createTestScratchSync("dohc-e2e-engine-guard-");
    expect(() =>
      requireE2eEngine({
        desktopTargetDir: join(root, "desktop"),
        cargoTargetDir: join(root, "cargo"),
        platform: "win32",
        override: null,
      }),
    ).toThrow(/cargo build --bin dohc-workspace-engine/);
  });

  it("does not destroy the source when it is a symlink AT the staged path", () => {
    // The inverse alias. Unlinking the destination first would delete the very
    // file the copy is about to read, failing ENOENT and leaving no daemon.
    const root = createTestScratchSync("dohc-e2e-engine-guard-");
    const cargoTargetDir = join(root, "cargo");
    const desktopTargetDir = join(root, "desktop");
    mkdirSync(cargoTargetDir, { recursive: true });
    mkdirSync(desktopTargetDir, { recursive: true });
    const staged = join(desktopTargetDir, "dohc-workspace-engine");
    const built = join(cargoTargetDir, "dohc-workspace-engine");
    writeFileSync(staged, "the only copy");
    try {
      symlinkSync(staged, built);
    } catch {
      return; // symlinks unavailable on this host
    }

    const result = requireE2eEngine({
      desktopTargetDir,
      cargoTargetDir,
      platform: "linux",
      override: null,
    });

    expect(result.copied).toBe(false);
    expect(readFileSync(staged, "utf8")).toBe("the only copy");
  });
});
