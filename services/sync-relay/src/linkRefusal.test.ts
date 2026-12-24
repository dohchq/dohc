import { expect, it } from "vitest";
import { LINK_REFUSALS, linkRefusalBody } from "@dohc/security-contract/link-refusal";
import { normalizeLinkRefusal } from "./linkRefusal";

it.each([401, 404])("hides non-contract %s bodies", async (status) => {
  const result = await normalizeLinkRefusal(
    Response.json({ error: "private path" }, { status }),
    "/sync/link/share",
  );
  expect(result.status).toBe(404);
  expect(await result.json()).toEqual({ ok: false, error: "not found" });
});

it.each([500, 503])("keeps %s outages retryable without exposing details", async (status) => {
  const result = await normalizeLinkRefusal(
    Response.json({ error: "private path" }, { status }),
    "/sync/link/share",
  );
  expect(result.status).toBe(503);
  expect(await result.json()).toEqual(linkRefusalBody("link_unavailable"));
});

it("keeps the time a busy server asked to wait", async () => {
  const result = await normalizeLinkRefusal(
    Response.json({}, { status: 503, headers: { "retry-after": "2" } }),
    "/sync/link/share",
  );
  expect(result.headers.get("retry-after")).toBe("2");
});

// Only the relay's own verified answer passes, and only on a live route.
it.each(["link_live_stopped", "link_live_starting"] as const)(
  "lets a live route say why editing is not live: %s",
  async (code) => {
    const answer = () =>
      Response.json(linkRefusalBody(code), { status: LINK_REFUSALS[code].status });
    const live = await normalizeLinkRefusal(answer(), "/sync/live/link-tickets", true);
    expect([live.status, await live.json()]).toEqual([503, linkRefusalBody(code)]);
    const other = await normalizeLinkRefusal(answer(), "/sync/link/share");
    expect([other.status, await other.json()]).toEqual([503, linkRefusalBody("link_unavailable")]);
    const forged = await normalizeLinkRefusal(
      Response.json({ ...linkRefusalBody(code), detail: "private host" }, { status: 503 }),
      "/sync/live/link-tickets",
      true,
    );
    expect(await forged.json()).toEqual(linkRefusalBody("link_live_unavailable"));
  },
);

it.each([
  ["/sync/link/collection-writes", 403, "share_op_rejected", 403],
  ["/sync/%6cink/collection-writes", 403, "share_op_rejected", 403],
  ["/sync/link/share", 403, "share_op_rejected", 404],
  ["/sync/link/collection-writes", 403, "share_read_only", 404],
])("normalizes %s status %s code %s to %s", async (path, status, code, expected) => {
  const body = { ok: false, code, error: "write refused" };
  const result = await normalizeLinkRefusal(Response.json(body, { status }), path);
  expect(result.status).toBe(expected);
  expect(await result.json()).toEqual(expected === 403 ? body : { ok: false, error: "not found" });
});
