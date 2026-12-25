import { describe, expect, it, vi } from "vitest";
import { createWorkLinks } from "./workLinks";

const reference = "aB_9-".repeat(8) + "aB_";

interface Entry {
  workspaceId: string;
  sync?: "on" | "paused";
  remote?: { serverUrl: string };
}

// The engine leaves a file's conversation without a chat.
function found(messageId: string) {
  return {
    status: "found" as const,
    reference,
    state: "live" as const,
    createdAtMs: 1,
    registration: "registered" as const,
    target: {
      kind: "message" as const,
      messageId,
      threadId: `thread-${messageId}`,
    },
  };
}

function links(
  entries: Entry[],
  resolveReference: (
    entry: Entry,
    reference: string,
  ) => Promise<ReturnType<typeof found> | { status: "unknown" } | null>,
) {
  return createWorkLinks<Entry>({
    workspaces: () => entries,
    summaryOf: (entry) => entry,
    resolveReference,
  });
}

describe("message links", () => {
  const synced: Entry = {
    workspaceId: "synced",
    sync: "on",
    remote: { serverUrl: "https://Dohc.Example/api/" },
  };

  it("links to the message on the origin of the workspace's server", async () => {
    const mint = vi.fn(async () => reference);
    await expect(links([synced], vi.fn()).messageLink(synced, mint)).resolves.toBe(
      `https://dohc.example/l/${reference}`,
    );
    expect(mint).toHaveBeenCalledOnce();
  });
});

describe("opening a work link", () => {
  const link = { server: "https://dohc.example", reference };
  const a: Entry = { workspaceId: "a", sync: "on", remote: { serverUrl: "https://dohc.example" } };
  const b: Entry = { workspaceId: "b", sync: "on", remote: { serverUrl: "https://dohc.example/" } };
  const elsewhere: Entry = {
    workspaceId: "elsewhere",
    sync: "on",
    remote: { serverUrl: "https://other.example" },
  };
  const local: Entry = { workspaceId: "local" };

  it("asks only workspaces that sync with the link's server", async () => {
    const asked: string[] = [];
    const resolve = vi.fn(async (entry: Entry) => {
      asked.push(entry.workspaceId);
      return entry.workspaceId === "b" ? found("m2") : { status: "unknown" as const };
    });
    await expect(links([local, elsewhere, a, b], resolve).resolve(link, "local")).resolves.toEqual({
      workspaceId: "b",
      channelId: null,
      threadId: "thread-m2",
      messageId: "m2",
    });
    expect(asked).toEqual(["a", "b"]);
  });
});
