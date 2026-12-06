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

const { assertBindingNotStateFolder, bindingOverlapsStateFolder, canonicalWorkspaceRoot } =
  await import("./createWorkspaceFolder");
const { createWorkspaceAuthorityOwner } = await import("./workspaceAuthorityOwner");

interface Workspace {
  workspaceId: string;
  rootPath: string;
}

// The refusal for a root inside the folder that holds dohc's settings.
const stateFolderRefusal = "is inside the folder that holds dohc's own settings";

let scratch: string;
let stateDir: string;
let registry: Map<string, Workspace>;

function owner() {
  return createWorkspaceAuthorityOwner<Workspace, object>({
    findWorkspace: (workspaceId) => registry.get(workspaceId) ?? null,
    canonicalizeRoot: canonicalWorkspaceRoot,
    createState: () => ({}),
  });
}

function folder(name: string): string {
  const path = join(scratch, name);
  mkdirSync(path, { recursive: true });
  return canonicalWorkspaceRoot(path);
}

// One authority-scoped call, as main's activity, dispatch, and engine-store paths make.
function check(authority: ReturnType<typeof owner>, workspaceId: string): void {
  const lease = authority.acquire(workspaceId);
  try {
    assertBindingNotStateFolder(lease.binding, () => stateDir);
  } finally {
    lease.release();
  }
}

// Attaches the workspace, which resolves its root once.
function open(authority: ReturnType<typeof owner>, workspaceId: string): void {
  authority.acquire(workspaceId).release();
}

function realpathsDuring(work: () => void): number {
  const before = realpaths.count;
  work();
  return realpaths.count - before;
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "dohc-state-folder-"));
  stateDir = folder("state");
  registry = new Map();
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("the state folder check for an open workspace", () => {
  it("resolves the state folder once for a burst of 30 calls", () => {
    registry.set("trip", { workspaceId: "trip", rootPath: folder("Trip") });
    const authority = owner();
    open(authority, "trip");

    expect(
      realpathsDuring(() => {
        for (let call = 0; call < 30; call += 1) check(authority, "trip");
      }),
    ).toBe(1);
  });

  it("checks again after a close and re-open", async () => {
    registry.set("trip", { workspaceId: "trip", rootPath: folder("Trip") });
    const authority = owner();
    check(authority, "trip");

    await authority.invalidate("trip");
    open(authority, "trip");
    expect(realpathsDuring(() => check(authority, "trip"))).toBe(1);
    expect(realpathsDuring(() => check(authority, "trip"))).toBe(0);
  });

  it("checks again when the registered root moves, also into the state folder", async () => {
    registry.set("trip", { workspaceId: "trip", rootPath: folder("Trip") });
    const authority = owner();
    check(authority, "trip");

    const moved = join(scratch, "state", "Trip");
    renameSync(join(scratch, "Trip"), moved);
    registry.set("trip", { workspaceId: "trip", rootPath: canonicalWorkspaceRoot(moved) });
    expect(() => check(authority, "trip")).toThrow("This workspace changed while this ran.");
    await authority.invalidate("trip");
    open(authority, "trip");
    expect(() => check(authority, "trip")).toThrow(stateFolderRefusal);
    expect(() => check(authority, "trip")).toThrow(stateFolderRefusal);
  });

  it("keeps each workspace's answer to itself across a switch", () => {
    registry.set("trip", { workspaceId: "trip", rootPath: folder("Trip") });
    registry.set("inside", { workspaceId: "inside", rootPath: folder("state/Inside") });
    const authority = owner();

    for (let round = 0; round < 3; round += 1) {
      check(authority, "trip");
      expect(() => check(authority, "inside")).toThrow(stateFolderRefusal);
    }
    const inside = authority.acquire("inside");
    expect(bindingOverlapsStateFolder(inside.binding, () => stateDir)).toBe(true);
    inside.release();
    const trip = authority.acquire("trip");
    expect(bindingOverlapsStateFolder(trip.binding, () => stateDir)).toBe(false);
    trip.release();
  });
});
