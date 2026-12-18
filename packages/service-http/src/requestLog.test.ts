import { afterEach, expect, it, vi } from "vitest";
import { createRequestLog } from "./requestLog";

const SECRET = Buffer.alloc(32, 11).toString("base64url");

afterEach(() => vi.restoreAllMocks());

it("refuses at startup a pattern that could hold a secret, an id or a second line", () => {
  for (const pattern of [
    `/s/${SECRET}`,
    "/sync/WorkspaceA/log",
    `/a/${"b".repeat(33)}`,
    "/s/\n",
    "/s?token",
    "unmatched",
    "s/*",
    "",
  ]) {
    expect(() => createRequestLog("test", [pattern]), JSON.stringify(pattern)).toThrow(TypeError);
  }
  expect(() =>
    createRequestLog("test", [
      "/sync/:workspaceId/log",
      "/s/*",
      "/s/",
      "/",
      "app",
      "/api/view/blob/:sha256",
    ]),
  ).not.toThrow();
});
