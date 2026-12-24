import { describe, expect, it } from "vitest";
import { RELAY_API_VERSION_HEADER } from "@dohc/workspace-contracts/relay-values";
import { relayApiVersionRefusal, relayApiVersionsFor } from "./apiVersion";

function headers(version?: string): Headers {
  return new Headers(version === undefined ? {} : { [RELAY_API_VERSION_HEADER]: version });
}

function refusalCode(
  path: string,
  engineMin: number,
  version?: string,
  authorization?: string,
): string | null {
  const request = new Request(`http://relay.test${path}`, { headers: headers(version) });
  if (authorization) request.headers.set("authorization", authorization);
  return (
    relayApiVersionRefusal(request.headers, relayApiVersionsFor(request, engineMin))?.code ?? null
  );
}

const SHA = "a".repeat(64);
const ENGINE_PATHS = [
  "/sync/workspaces",
  "/sync/ws-a/log",
  "/sync/ws-a/log/origin-a/3",
  "/sync/ws-a/epoch",
  "/sync/ws-a/keys",
  "/sync/ws-a/blobs/have",
  `/sync/ws-a/blobs/${SHA}`,
  "/sync/shares/share-a/log",
  `/sync/shares/share-a/blobs/${SHA}`,
  "/sync/shares/share-a/proposals",
  "/sync/shares/share-a/collection-writes",
  "/sync/ws-a/live-notes",
  "/sync/ws-a/live-notes/seeds",
];

describe("relay API version", () => {
  it("refuses version 1 on the engine's routes at engine minimum 2, and serves version 2 there", () => {
    for (const path of ENGINE_PATHS) {
      expect(refusalCode(path, 2, "1"), path).toBe("api_version_too_old");
      expect(refusalCode(path, 2), path).toBe("api_version_too_old");
      expect(refusalCode(path, 2, "2"), path).toBeNull();
    }
  });
});
