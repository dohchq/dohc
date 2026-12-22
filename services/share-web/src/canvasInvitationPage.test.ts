import { parseCanvasInvitationUrl } from "@dohc/workspace-contracts/deep-links";
import { afterEach, expect, it, vi } from "vitest";
import { createShareWebApplication } from "./server";

const HOST = "share.example.test";
afterEach(() => vi.restoreAllMocks());

function site() {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fetchRelay = vi.fn(async () => new Response(null, { status: 500 }));
  const { handle } = createShareWebApplication({
    publicRelayUrl: "https://relay.public.test",
    relayUrl: "http://relay.test",
    publicHosts: new Set([HOST]),
    fetchRelay,
  });
  const get = (path: string) =>
    handle(new Request(`https://${HOST}${path}`, { headers: { host: HOST } }));
  return { get, fetchRelay, log };
}

it("opens the canvas in dohc without looking anything up or naming anyone", async () => {
  const { get, fetchRelay, log } = site();
  const response = await get("/s/canvas/share-1");
  expect(response.status).toBe(200);
  const page = await response.text();
  const href = /<a href="(dohc:[^"]+)">Open in dohc<\/a>/u.exec(page)?.[1];
  expect(parseCanvasInvitationUrl(href!)).toEqual({
    shareId: "share-1",
    serverUrl: `https://${HOST}`,
  });
  expect(page).toContain('href="https://dohc.computer/#downloads"');
  // Every share ID gets the same page, so it can't say which ones exist.
  const other = await (await get("/s/canvas/share-2")).text();
  expect(other.replaceAll("share-2", "share-1")).toBe(page);
  expect(fetchRelay).not.toHaveBeenCalled();
  expect(JSON.stringify(log.mock.calls)).not.toContain("share-1");
});

it("runs no script, and tells no other site or cache where it was", async () => {
  const response = await site().get("/s/canvas/share-1");
  expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(await response.text()).not.toContain("<script");
});
