import { parseAccessRule } from "@dohc/security-contract/access-rules";
import type { WorkspaceSearchResult } from "@dohc/workspace-contracts/retrieval";
import { afterEach, describe, expect, it } from "vitest";
import { memberShare } from "./storage/workspaceStanding";
import { searchWorkspacePages, type PhoneSearchFiles } from "./phoneSearch";
import { closeTestStorages, testStorage } from "./testing";

afterEach(async () => {
  await closeTestStorages();
});

type Hit = WorkspaceSearchResult["results"][number];

function hit(overrides: Partial<Hit>): Hit {
  return {
    id: "hit-1",
    kind: "page",
    title: "Plan",
    snippet: "Stay in Alfama",
    path: "docs/plan.md",
    objectId: "object-plan",
    matchedTerms: ["alfama"],
    related: [
      {
        kind: "chat",
        edge: "chat-linked-file",
        direction: "in",
        title: "Secret thread",
        path: "private/budget.md",
        threadId: "thread-secret",
      },
    ],
    ...overrides,
  };
}

function searchResult(overrides: Partial<WorkspaceSearchResult>): WorkspaceSearchResult {
  return {
    versionId: "main",
    results: [],
    neighbors: [],
    complete: true,
    indexBuilding: false,
    policyDegraded: false,
    mountsCovered: true,
    sharedChannelRowsUncovered: 0,
    truncated: false,
    ...overrides,
  };
}

function mockFiles(
  paths: readonly string[],
  search: (input: {
    query: string;
    surfaces: ["page"];
    pathPrefix?: string;
    includeNeighbors: false;
    limit: number;
  }) => WorkspaceSearchResult | Promise<WorkspaceSearchResult>,
): PhoneSearchFiles & { calls: Array<Parameters<PhoneSearchFiles["retrieveWorkspace"]>[0]> } {
  const calls: Array<Parameters<PhoneSearchFiles["retrieveWorkspace"]>[0]> = [];
  return {
    calls,
    getActiveVersion: async () => ({ id: "main" }),
    listTextFileMetadata: async () => paths.map((path) => ({ path })),
    retrieveWorkspace: async (input) => {
      calls.push(input);
      return await search(input);
    },
  };
}

async function memberFixture(rules: ReadonlyArray<{ folder: string; yaml: string }>) {
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId: "trip", ownerUserId: "ana", createdAtMs: 1 });
  storage.inviteWorkspaceMember({
    workspaceId: "trip",
    actorUserId: "ana",
    workspaceName: "Lisbon",
    email: "ben@dohc.test",
    recipientUserId: "ben",
    newMemberId: () => "member-ben",
    newGrantId: () => "grant-ben",
    newShareId: () => "share-trip",
    nowMs: 1,
  });
  for (const [index, entry] of rules.entries()) {
    expect(
      storage.changeFolderRule({
        workspaceId: "trip",
        actorUserId: "ana",
        change: { kind: "create", folder: entry.folder, rule: parseAccessRule(entry.yaml)! },
        nowMs: 2 + index,
      }),
    ).toMatchObject({ ok: true });
  }
  const member = memberShare(storage, "trip", "ben", "read");
  if (!member) throw new Error("expected memberShare");
  return member;
}

describe("searchWorkspacePages", () => {
  it("queries pages only with includeNeighbors:false, excludes non-Markdown drawings, and strips related metadata", async () => {
    const files = mockFiles(["docs/plan.md", "docs/sketch.excalidraw", ".env"], () =>
      searchResult({
        results: [
          hit({ path: ".env", title: "Secrets", snippet: "TOKEN=1" }),
          hit({ path: "docs/sketch.excalidraw", title: "Sketch", snippet: "alfama" }),
          hit({
            path: "docs/plan.md",
            title: "Plan",
            snippet: "Stay in Alfama",
            objectId: "obj-1",
          }),
        ],
        neighbors: [
          {
            kind: "page",
            id: "n1",
            title: "Neighbor",
            path: "docs/n.md",
            via: [{ fromId: "hit-1", fromTitle: "Plan", edge: "wikilink", direction: "out" }],
          },
        ],
      }),
    );
    const result = await searchWorkspacePages(files, {
      workspaceId: "trip",
      query: "alfama",
      limit: 20,
      member: null,
      signal: new AbortController().signal,
    });
    expect(files.calls).toEqual([
      { query: "alfama", surfaces: ["page"], includeNeighbors: false, limit: 50 },
    ]);
    expect(result).toEqual({
      ok: true,
      results: [{ path: "docs/plan.md", title: "Plan", snippet: "Stay in Alfama" }],
      indexBuilding: false,
      truncated: false,
      complete: true,
    });
    expect(result.results[0]).not.toHaveProperty("related");
    expect(result.results[0]).not.toHaveProperty("objectId");
  });

  it("prevents 50 hidden-file or private chat hits from leaking or crowding out a visible page for a joined Member", async () => {
    const member = await memberFixture([
      { folder: "private", yaml: "people:\n  cara@dohc.test: edit\n" },
    ]);
    const hiddenPaths = Array.from(
      { length: 50 },
      (_, i) => `private/secret-${String(i).padStart(2, "0")}.md`,
    );
    const allPaths = [...hiddenPaths, "docs/plan.md", "README.md"];
    const allHits: Hit[] = [
      hit({
        id: "chat-leak",
        kind: "chat",
        path: undefined,
        title: "Private DM",
        snippet: "quartz secret",
      }),
      ...hiddenPaths.map((p, i) =>
        hit({
          id: `hidden-${i}`,
          path: p,
          title: `Top Secret ${i}`,
          snippet: `CONFIDENTIAL quartz ${i}`,
          objectId: `obj-hidden-${i}`,
          matchedTerms: ["quartz", "secret"],
        }),
      ),
      hit({
        id: "visible-doc",
        path: "docs/plan.md",
        title: "Trip Plan",
        snippet: "Visible quartz notes for Lisbon",
        objectId: "obj-plan",
        matchedTerms: ["quartz"],
      }),
    ];
    const files = mockFiles(allPaths, (input) => {
      const matching = allHits.filter((entry) => {
        if (!input.pathPrefix) return true;
        return (
          entry.path === input.pathPrefix ||
          (typeof entry.path === "string" && entry.path.startsWith(`${input.pathPrefix}/`))
        );
      });
      const sliced = matching.slice(0, input.limit);
      return searchResult({
        results: sliced,
        truncated: matching.length > input.limit,
        complete: matching.length <= input.limit,
      });
    });

    const result = await searchWorkspacePages(files, {
      workspaceId: "trip",
      query: "quartz",
      limit: 20,
      member,
      signal: new AbortController().signal,
    });

    expect(
      files.calls.every(
        (call) => call.surfaces.join(",") === "page" && call.includeNeighbors === false,
      ),
    ).toBe(true);
    expect(files.calls.map((call) => call.pathPrefix)).toEqual(["docs", "README.md"]);
    expect(result).toEqual({
      ok: true,
      results: [
        {
          path: "docs/plan.md",
          title: "Trip Plan",
          snippet: "Visible quartz notes for Lisbon",
        },
      ],
      indexBuilding: false,
      truncated: false,
      complete: true,
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("private/secret");
    expect(serialized).not.toContain("CONFIDENTIAL");
    expect(serialized).not.toContain("Private DM");
    expect(serialized).not.toContain("Secret thread");
  });

  it("returns visible page snippets as written without probing hidden filenames", async () => {
    const member = await memberFixture([
      { folder: "private", yaml: "people:\n  cara@dohc.test: edit\n" },
    ]);
    const files = mockFiles(["private/layoffs.md", "docs/plan.md"], (input) =>
      searchResult({
        results:
          input.pathPrefix === "docs"
            ? [
                hit({
                  id: "visible-with-links",
                  path: "docs/plan.md",
                  title: "Plan",
                  snippet: "quartz [[layoffs]] [[nothing]]",
                  matchedTerms: ["quartz"],
                }),
              ]
            : [],
      }),
    );
    const result = await searchWorkspacePages(files, {
      workspaceId: "trip",
      query: "quartz",
      limit: 20,
      member,
      signal: new AbortController().signal,
    });
    expect(result.results).toEqual([
      {
        path: "docs/plan.md",
        title: "Plan",
        snippet: "quartz [[layoffs]] [[nothing]]",
      },
    ]);
  });

  it("handles nested hidden subfolders and case-twin rules without scanning hidden subtrees", async () => {
    const member = await memberFixture([
      { folder: "docs/secret", yaml: "people:\n  cara@dohc.test: edit\n" },
    ]);
    const files = mockFiles(
      ["docs/plan.md", "docs/secret/keys.md", "Docs/other.md", "public/readme.md"],
      (input) =>
        searchResult({
          results:
            input.pathPrefix === "docs/plan.md"
              ? [hit({ path: "docs/plan.md", title: "Plan", snippet: "Match" })]
              : [],
        }),
    );
    const result = await searchWorkspacePages(files, {
      workspaceId: "trip",
      query: "match",
      limit: 20,
      member,
      signal: new AbortController().signal,
    });
    expect(files.calls.map((c) => c.pathPrefix)).toEqual([
      "public",
      "Docs/other.md",
      "docs/plan.md",
    ]);
    expect(result.results.map((r) => r.path)).toEqual(["docs/plan.md"]);
  });
});
