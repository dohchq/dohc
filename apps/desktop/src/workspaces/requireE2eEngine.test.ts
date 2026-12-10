import { mkdirSync, symlinkSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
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

  it("REFRESHES a staged daemon that is older than the cargo-built one", () => {
    // Without this, `cargo build` refreshes only the workspace-root binary and
    // Electron keeps launching the stale staged copy — while the seed helper
    // picks the newest candidate. The specs then seed with one daemon version
    // and exercise another.
    const root = createTestScratchSync("dohc-e2e-engine-guard-");
    const cargoTargetDir = join(root, "cargo");
    const desktopTargetDir = join(root, "desktop");
    mkdirSync(cargoTargetDir, { recursive: true });
    mkdirSync(desktopTargetDir, { recursive: true });
    const staged = join(desktopTargetDir, "dohc-workspace-engine");
    const built = join(cargoTargetDir, "dohc-workspace-engine");
    writeFileSync(staged, "stale");
    writeFileSync(built, "fresh");
    utimesSync(staged, 1_700_000_000, 1_700_000_000);
    utimesSync(built, 1_800_000_000, 1_800_000_000);

    const result = requireE2eEngine({
      desktopTargetDir,
      cargoTargetDir,
      platform: "linux",
      override: null,
    });

    expect(result.refreshed).toBe(true);
    // Content, not just the flag — the flag alone would pass a no-op copy.
    expect(readFileSync(staged, "utf8")).toBe("fresh");
  });

  it("stages an explicit override even when the cargo build is newer", () => {
    // Electron always launches the staged path, so an override honoured only by
    // the seed helper would leave Playwright seeding with the override and
    // exercising the staged file — the skew this refresh exists to remove,
    // arriving from the other direction.
    const root = createTestScratchSync("dohc-e2e-engine-guard-");
    const cargoTargetDir = join(root, "cargo");
    const desktopTargetDir = join(root, "desktop");
    const overrideDir = join(root, "custom");
    mkdirSync(cargoTargetDir, { recursive: true });
    mkdirSync(desktopTargetDir, { recursive: true });
    mkdirSync(overrideDir, { recursive: true });
    const staged = join(desktopTargetDir, "dohc-workspace-engine");
    const built = join(cargoTargetDir, "dohc-workspace-engine");
    const override = join(overrideDir, "dohc-workspace-engine");
    writeFileSync(staged, "stale");
    writeFileSync(built, "root-build");
    writeFileSync(override, "override-build");
    utimesSync(staged, 1_700_000_000, 1_700_000_000);
    // Deliberately the newest, so a naive mtime rule would pick it over the
    // override.
    utimesSync(built, 1_900_000_000, 1_900_000_000);
    utimesSync(override, 1_800_000_000, 1_800_000_000);

    const result = requireE2eEngine({
      desktopTargetDir,
      cargoTargetDir,
      platform: "linux",
      override,
    });

    expect(result.binary).toBe(staged);
    expect(readFileSync(staged, "utf8")).toBe("override-build");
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
