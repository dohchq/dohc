import { describe, expect, it } from "vitest";
import {
  RELAY_API_VERSION,
  RELAY_API_VERSION_HEADER,
} from "@dohc/workspace-contracts/relay-values";
import { RELAY_API_VERSIONS, relayApiVersionRefusal, relayApiVersionsFor } from "./apiVersion";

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
  it("serves versions 1 to 5, the version clients send, and a request that names none", () => {
    expect(RELAY_API_VERSIONS).toEqual({ min: 1, max: 5 });
    expect(RELAY_API_VERSION).toBeLessThanOrEqual(RELAY_API_VERSIONS.max);
    expect(relayApiVersionRefusal(headers(String(RELAY_API_VERSION)))).toBeNull();
    expect(relayApiVersionRefusal(headers("2"))).toBeNull();
    expect(relayApiVersionRefusal(headers())).toBeNull();
    expect(relayApiVersionRefusal(headers("3"))).toBeNull();
    expect(relayApiVersionRefusal(headers("4"))).toBeNull();
    expect(relayApiVersionRefusal(headers("5"))).toBeNull();
    expect(relayApiVersionRefusal(headers("6"))?.code).toBe("api_version_too_new");
  });

  it("refuses a value that is not one positive integer", () => {
    for (const value of ["", "0", "01", "1.0", "-1", "one", "1, 2", "1".repeat(10)]) {
      const refusal = relayApiVersionRefusal(headers(value));
      expect(refusal?.code, value).toBe("bad_request");
      expect(refusal?.statusCode, value).toBe(400);
    }
  });

  it("refuses version 1 on the engine's routes at engine minimum 2, and serves version 2 there", () => {
    for (const path of ENGINE_PATHS) {
      expect(refusalCode(path, 2, "1"), path).toBe("api_version_too_old");
      expect(refusalCode(path, 2), path).toBe("api_version_too_old");
      expect(refusalCode(path, 2, "2"), path).toBeNull();
    }
  });
});
