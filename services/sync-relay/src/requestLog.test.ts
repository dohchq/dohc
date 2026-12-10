import { serveFetchHandler } from "@dohc/service-http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SYNC_RELAY_REQUEST_LOG } from "./server";
import { closeTestStorages, testHandler, testStorage } from "./testing";

const AT = "2026-11-12T11:02:03.456Z";
const SECRET = Buffer.alloc(32, 11).toString("base64url");

let server: Server | undefined;
let lines: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(AT));
  lines = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  await closeTestStorages();
});

async function listen(): Promise<string> {
  server = serveFetchHandler({
    handler: testHandler(await testStorage()),
    maxBodyBytes: () => 1024 * 1024,
    oversized: () => new Response(null, { status: 413 }),
    failure: () => new Response(null, { status: 500 }),
    requestLog: SYNC_RELAY_REQUEST_LOG,
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function read(response: Promise<Response>): Promise<Response> {
  const answered = await response;
  await answered.arrayBuffer();
  return answered;
}

it("logs a matched route as its pattern, never the ids in its path or its query", async () => {
  const base = await listen();
  const log = await read(
    fetch(`${base}/sync/workspace-a/log?since=0&limit=10`, {
      headers: { authorization: "Bearer user:a" },
    }),
  );
  const link = await read(
    fetch(`${base}/sync/link/share`, { headers: { authorization: `LinkCapability ${SECRET}` } }),
  );
  const hook = await read(fetch(`${base}/sync/hooks/${SECRET}`, { method: "POST" }));
  const move = await read(fetch(`${base}/sync/shares/private-share/move-path`, { method: "POST" }));
  expect(lines).toEqual([
    `[sync-relay] request ${AT} GET /sync/:workspaceId/log ${log.status}`,
    `[sync-relay] request ${AT} GET /sync/link/share ${link.status}`,
    `[sync-relay] request ${AT} POST /sync/hooks/:token ${hook.status}`,
    `[sync-relay] request ${AT} POST /sync/shares/:shareId/move-path ${move.status}`,
  ]);
  expect(lines.join("\n")).not.toContain(SECRET);
  expect(lines.join("\n")).not.toContain("private-share");
});
