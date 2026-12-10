import { describe, expect, it, vi } from "vitest";
import type { CollectionGetRecordResult } from "@dohc/workspace-contracts";
import { recordHistoryForIpc, type RecordHistoryAuthors } from "./recordHistoryIpc";
import { createHistoryLabels } from "../automations/shareRoster";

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

describe("Record History live authors", () => {
  it("names the owner's Button press and automation on a recipient using real history labels", async () => {
    const labels = createHistoryLabels({
      snapshot: () => ({
        roster: null,
        owner: false,
        context: "recipient",
        inventory: undefined,
        shareView: {
          granterUserId: "owner",
          sharerName: "Mira",
          granterEmail: "mira@example.test",
        },
      }),
      lookupAccounts: vi.fn(),
    });
    const page = await recordHistoryForIpc(
      {
        history: [
          {
            ...change("human"),
            actorKind: "automation",
            authorOriginId: "stamp",
            onBehalfOf: "owner",
            automationRun: { claimId: "button-press", automationName: "Stamp" },
          },
          { ...change("human"), historyId: 2, authorOriginId: "owner" },
        ],
        nextBeforeHistoryId: null,
      },
      {
        ...names(),
        prepare: (ids) =>
          labels.prepare(
            "received",
            ids.map((userId) => ({ userId })),
          ),
        person: (id) => labels.person("received", id),
      },
    );
    expect(page.entries.map((entry) => entry.author)).toEqual([
      {
        kind: "automation",
        automationId: "stamp",
        name: "Stamp",
        person: "Mira",
        run: { claimId: "button-press", location: "unchecked" },
      },
      { kind: "human", name: "Mira" },
    ]);
  });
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
  it.each(["human", "agent"] as const)(
    "keeps a %s row's local person unnamed and off account lookups",
    async (actorKind) => {
      const localId = "local:installation-1";
      const prepare = vi.fn();
      const person = vi.fn(() => "Someone you shared with");
      const row = {
        ...change(actorKind),
        onBehalfOf: localId,
        ...(actorKind === "human" ? { authorOriginId: localId } : {}),
      };
      const page = await recordHistoryForIpc(
        { history: [row], nextBeforeHistoryId: null },
        { ...names(), person, prepare },
      );
      expect
        .soft(page.entries[0]?.author)
        .toEqual(actorKind === "human" ? null : { kind: "agent", name: "Agent" });
      expect.soft(prepare).toHaveBeenCalledExactlyOnceWith([]);
      expect(person).not.toHaveBeenCalled();
    },
  );
});
