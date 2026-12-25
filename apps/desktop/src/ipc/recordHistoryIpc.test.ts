import { describe, expect, it, vi } from "vitest";
import type { CollectionGetRecordResult } from "@dohc/workspace-contracts";
import {
  recordHistoryForIpc,
  workspaceHistoryPersonIsNamed,
  type RecordHistoryAuthors,
} from "./recordHistoryIpc";

const change = (actorKind: "human" | "agent"): CollectionGetRecordResult["history"][number] => ({
  historyId: 1,
  field: "Status",
  previous: { present: true, value: "Open" },
  next: { present: true, value: "Done" },
  recordedAtMs: 1,
  actorKind,
  authorOriginId: actorKind === "human" ? "ana" : "helper",
  onBehalfOf: "ana",
  depth: 0,
  automationRun: null,
  linkAuthor: null,
});
const names = (): RecordHistoryAuthors => ({
  prepare: () => {},
  person: (id) => (id === "ana" ? "Ana" : null),
  agent: () => "Agent",
  automationName: () => null,
  runAvailable: async () => false,
});

describe("who History names", () => {
  it("names other people but never the owner while syncing", () => {
    const workspace = {
      remote: { serverUrl: "https://sync.example", ownerUserId: "owner" },
    } as never;
    expect(workspaceHistoryPersonIsNamed("ana", workspace, "local:here")).toBe(true);
    expect(workspaceHistoryPersonIsNamed("owner", workspace, "local:here")).toBe(false);
    expect(workspaceHistoryPersonIsNamed("local:other", workspace, "local:here")).toBe(false);
  });
});

describe("Record History live authors", () => {
  it("names a link without its ids or account lookups", async () => {
    const linkAuthor = {
      kind: "link" as const,
      grantId: "ended-link",
      grantGeneration: 2,
      publicPrincipalId: "public-holder",
    };
    const person = vi.fn();
    const prepare = vi.fn();
    const page = await recordHistoryForIpc(
      {
        history: [
          {
            ...change("human"),
            actorKind: null,
            authorOriginId: null,
            onBehalfOf: null,
            linkAuthor,
          },
        ],
        nextBeforeHistoryId: null,
      },
      { ...names(), person, prepare },
    );
    expect(page.entries[0]?.author).toEqual({ kind: "link" });
    expect(person).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledExactlyOnceWith([]);
  });
});
