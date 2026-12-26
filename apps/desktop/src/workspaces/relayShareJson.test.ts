import { DATASET_STORAGE_FULL } from "@dohc/security-contract/dataset";
import { describe, expect, it } from "vitest";
import { ipcWireError, readCollectionStorageFull, withErrorWords } from "../ipc/errorWords";
import { createRelayShareJson } from "./relayShareJson";
import { createRelayShareResponses } from "./relayShareResponses";

const credentials = {
  serverUrl: "https://account",
  relayUrl: "https://relay",
  userId: "old",
  token: "old-token",
};

describe("a Collection the relay can't open", () => {
  const refused = (body: object) =>
    createRelayShareJson(
      createRelayShareResponses({
        fetch: async () =>
          new Response(JSON.stringify(body), { status: 503, headers: { "retry-after": "5" } }),
        unauthorized: async () => false,
        sessionEnded: () => false,
      }),
    )(credentials, "/sync/w/datasets/00000000-0000-4000-8000-000000000001/invoke", {
      method: "POST",
      body: "{}",
    }).catch((caught: unknown) => new Error(String(ipcWireError(caught))));

  it("says that storage is full in the server's words, after the error crosses to the window", async () => {
    const message =
      "There isn't enough storage to open this Collection. Its owner can permanently delete a Collection they don't need, or ask whoever runs the server for more room.";
    const error = await refused({ code: DATASET_STORAGE_FULL, message });
    expect(readCollectionStorageFull(error)).toBe(message);
    expect(withErrorWords("dohc could not load People.", error)).toBe(
      `dohc could not load People. ${message}`,
    );
  });

  it("keeps the plain words for any other cause", async () => {
    const error = await refused({ code: "worker_stopped", message: "internal text" });
    expect(readCollectionStorageFull(error)).toBeNull();
    expect(withErrorWords("dohc could not load People.", error)).not.toContain("internal text");
  });
});
