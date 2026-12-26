import { existsSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TextFileSnapshot } from "@dohc/workspace-contracts/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTestScratch } from "./testTemp";
import {
  historyExcludesSubtree,
  policyAdmitsNewPath,
  readWorkspaceEnginePolicy,
  resolveEngineSearchPolicy,
  type WorkspaceEnginePolicySnapshot,
} from "./workspaceEnginePolicyFile";

describe("historyExcludesSubtree", () => {
  const excludes = (
    rules: Array<{ path: string; tracked?: boolean }>,
    folder: string,
    errors: string[] = [],
  ) => historyExcludesSubtree(snapshot({ filesPolicy: rules, errors }), folder);

  it("proves a folder excluded only by a rule covering its whole subtree", () => {
    expect(excludes([{ path: "build/**", tracked: false }], "build")).toBe(true);
    expect(excludes([{ path: "build/**", tracked: false }], "build/cache")).toBe(true);
    expect(excludes([{ path: "*/cache/**", tracked: false }], "app/cache")).toBe(true);
    expect(excludes([{ path: "**", tracked: false }], "anything")).toBe(true);
    expect(excludes([{ path: "build/*", tracked: false }], "build")).toBe(false);
    expect(excludes([{ path: "build/**/x", tracked: false }], "build")).toBe(false);
    expect(excludes([{ path: "build/cache/**", tracked: false }], "build")).toBe(false);
    expect(excludes([], "build")).toBe(false);
  });
});

function snapshot(
  overrides: Partial<WorkspaceEnginePolicySnapshot> = {},
): WorkspaceEnginePolicySnapshot {
  return { filesPolicy: null, visibilityPolicy: null, errors: [], unreadable: [], ...overrides };
}

function fileSnapshot(path: string): TextFileSnapshot {
  return {
    objectId: "object-1",
    versionId: "main",
    path,
    text: "body\n",
    updatedAtMs: 1,
    latestMomentId: "moment-1",
    metadata: { origin: "local-file" },
  };
}

describe("policyAdmitsNewPath", () => {
  const rules = { filesPolicy: [{ path: "docs/private/**", tracked: false }] };

  it("applies a rule under any spelling where the disk ignores case", () => {
    const admits = (path: string, from?: string) =>
      policyAdmitsNewPath(snapshot({ ...rules, ignoresCase: true }), path, from);
    expect(admits("docs/private/a.md")).toBe(false);
    expect(admits("Docs/Private/a.md")).toBe(false);
    expect(admits("Docs/a.md")).toBe(true);
    // Into the folder, inside it, and out of it.
    expect(admits("Docs/Private/a.md", "Docs/a.md")).toBe(false);
    expect(admits("Docs/Private/b.md", "Docs/Private/a.md")).toBe(true);
    expect(admits("Docs/a.md", "Docs/Private/a.md")).toBe(true);
  });

  it("keeps two folders apart where the disk does", () => {
    expect(policyAdmitsNewPath(snapshot(rules), "Docs/private/a.md")).toBe(true);
    expect(policyAdmitsNewPath(snapshot(rules), "docs/private/a.md")).toBe(false);
  });
});

describe("resolveEngineSearchPolicy", () => {
  it.each([
    { filesPolicy: [{ path: "docs/private/**", searchable: false }] },
    { visibilityPolicy: [{ path: "docs/private/**", visibility: "hidden" as const }] },
  ])("hides a file under any spelling where the disk ignores case", (rules) => {
    const shows = (ignoresCase: boolean, path: string) => {
      const decision = resolveEngineSearchPolicy(snapshot({ ...rules, ignoresCase }));
      return decision.kind === "search" && decision.fileVisibility(fileSnapshot(path)).searchable;
    };
    expect(shows(true, "Docs/private/a.md")).toBe(false);
    expect(shows(true, "Docs/a.md")).toBe(true);
    expect(shows(false, "Docs/private/a.md")).toBe(true);
  });

  it("resolves searchability from clean policies (searchable/hidden/secret floor)", () => {
    const decision = resolveEngineSearchPolicy(
      snapshot({
        filesPolicy: [{ path: "docs/**", searchable: false }],
        visibilityPolicy: [{ path: "private/**", visibility: "hidden" }],
      }),
    );
    expect(decision.kind).toBe("search");
    if (decision.kind !== "search") return;
    expect(decision.fileVisibility(fileSnapshot("notes/today.md"))).toEqual({
      searchable: true,
    });
    expect(decision.fileVisibility(fileSnapshot("docs/plan.md"))).toEqual({
      searchable: false,
      reason: "ignored",
    });
    expect(decision.fileVisibility(fileSnapshot("private/plan.md"))).toEqual({
      searchable: false,
      reason: "ignored",
    });
    expect(decision.fileVisibility(fileSnapshot(".env"))).toEqual({
      searchable: false,
      reason: "secret",
    });
  });
});

describe("readWorkspaceEnginePolicy + resolveEngineSearchPolicy (fail closed end to end)", () => {
  let root: string;

  beforeEach(async () => {
    root = await createTestScratch("dohc-engine-policy-");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reports a non-UTF-8 policy instead of showing an unexplained empty search", async () => {
    await readWorkspaceEnginePolicy(root);
    await writeFile(
      join(root, ".dohc", "files.toml"),
      Buffer.from('# café\n[[rule]]\npath = "private/**"\ntracked = false\n', "latin1"),
    );
    const policy = await readWorkspaceEnginePolicy(root);
    expect(policy.unreadable).toEqual([".dohc/files.toml"]);
    expect(resolveEngineSearchPolicy(policy).kind).toBe("blocked");
  });

  it("a malformed files.toml on disk blocks search instead of widening it", async () => {
    await readWorkspaceEnginePolicy(root); // bootstraps .dohc
    await writeFile(join(root, ".dohc", "files.toml"), "this is [[ not toml");
    const policy = await readWorkspaceEnginePolicy(root);
    expect(policy.errors.length).toBeGreaterThan(0);
    expect(policy.unreadable).toEqual([".dohc/files.toml"]);
    expect(resolveEngineSearchPolicy(policy).kind).toBe("blocked");
  });

  it("asks the disk whether it ignores case once there are rules", async () => {
    expect(await readWorkspaceEnginePolicy(root)).not.toHaveProperty("ignoresCase");
    const rule = '[[rule]]\npath = "private/**"\ntracked = false\n';
    await writeFile(join(root, ".dohc", "files.toml"), rule);
    const { ignoresCase } = await readWorkspaceEnginePolicy(root);
    expect(ignoresCase).toBe(existsSync(join(root, ".DOHC")));
    if (!ignoresCase) return;
    // However the disk spells the folder the rules are in.
    await rename(join(root, ".dohc"), join(root, ".DOHC"));
    expect(await readWorkspaceEnginePolicy(root)).toMatchObject({ ignoresCase: true });
  });
});
