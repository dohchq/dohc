import { parseAccessRule } from "@dohc/security-contract/access-rules";
import { marker, newCanvas } from "@dohc/workspace-contracts/canvas";
import type { WorkspaceSearchResult } from "@dohc/workspace-contracts/retrieval";
import { afterEach, describe, expect, it } from "vitest";
import { memberShare } from "./storage/workspaceStanding";
import { searchWorkspacePages, type PhoneSearchFiles } from "./phoneSearch";
import { appendLog, closeTestStorages, moment, putBlob, testHandler, testStorage } from "./testing";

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
  storage.members.invite({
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
  return { storage, member };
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
      storage: await testStorage(),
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
    const { storage, member } = await memberFixture([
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
      storage,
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

  it("handles nested hidden subfolders and case-twin rules without scanning hidden subtrees", async () => {
    const { storage, member } = await memberFixture([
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
      storage,
      signal: new AbortController().signal,
    });
    expect(files.calls.map((c) => c.pathPrefix)).toEqual([
      "public",
      "Docs/other.md",
      "docs/plan.md",
    ]);
    expect(result.results.map((r) => r.path)).toEqual(["docs/plan.md"]);
  });

  it("leaves a moved canvas layout out of a Member's results, and shows a rewritten one by name", async () => {
    const { storage, member } = await memberFixture([]);
    const h = testHandler(storage);
    const layout = marker(newCanvas("Shop").id);
    const original = '{"channelName":"Shop","roomId":null,"cards":[]}';
    const edited = '{"channelName":"Shop","roomId":null,"cards":[{"view":{"search":"alfama"}}]}';
    const note = "# The old shop";
    for (const content of [original, edited, note]) await putBlob(h, "ana", "trip", content);
    const move = (objectId: string, path: string) =>
      moment(path, original, {
        operation: "rename",
        objectId,
        beforePath: layout,
        beforeContent: original,
      });
    const save = (objectId: string, path: string, content: string) =>
      moment(path, content, { objectId, beforePath: path, beforeContent: original });
    await appendLog(h, "ana", "trip", [
      moment(layout, original, { objectId: "moved" }),
      move("moved", "docs/moved.md"),
      moment(layout, original, { objectId: "edited" }),
      move("edited", "docs/edited.md"),
      save("edited", "docs/edited.md", edited),
      moment(layout, original, { objectId: "rewritten" }),
      move("rewritten", "docs/rewritten.md"),
      save("rewritten", "docs/rewritten.md", note),
    ]);
    const files = mockFiles([], () =>
      searchResult({
        results: [
          ...["moved", "edited", "rewritten"].map((objectId) =>
            hit({ path: `docs/${objectId}.md`, objectId, title: "Private", snippet: "alfama" }),
          ),
          hit({ path: "docs/plan.md", objectId: "object-plan" }),
        ],
      }),
    );
    // An engine can leave the object out.
    const unnamed = mockFiles([], () =>
      searchResult({ results: [hit({ path: "docs/moved.md", objectId: undefined })] }),
    );
    const search = async (from: PhoneSearchFiles, reader: typeof member | null) =>
      (
        await searchWorkspacePages(from, {
          workspaceId: "trip",
          query: "alfama",
          limit: 20,
          member: reader,
          storage,
          signal: new AbortController().signal,
        })
      ).results;
    const plan = { path: "docs/plan.md", title: "Plan", snippet: "Stay in Alfama" };
    expect(await search(files, member)).toEqual([
      { path: "docs/rewritten.md", title: "rewritten", snippet: "" },
      plan,
    ]);
    expect(await search(unnamed, member)).toEqual([]);
    expect(await search(files, null)).toEqual([
      { path: "docs/moved.md", title: "Private", snippet: "alfama" },
      { path: "docs/edited.md", title: "Private", snippet: "alfama" },
      { path: "docs/rewritten.md", title: "Private", snippet: "alfama" },
      plan,
    ]);
  });
});
