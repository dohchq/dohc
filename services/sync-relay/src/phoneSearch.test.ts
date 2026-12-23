import type { WorkspaceSearchResult } from "@dohc/workspace-contracts/retrieval";
import { afterEach, describe, expect, it } from "vitest";
import { searchWorkspacePages, type PhoneSearchFiles } from "./phoneSearch";
import { closeTestStorages } from "./testing";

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

});
