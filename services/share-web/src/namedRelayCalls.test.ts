import { expect, it } from "vitest";
import { createAccountDoor } from "./namedRelayCalls";

it("admits a signed-in page's request and sends the relay this server's credentials", async () => {
  const door = createAccountDoor(
    {
      relayUrl: "http://relay.invalid",
      publicOrigin: "https://share.example.test",
      exchangeKey: "door-exchange-key-at-least-32-characters",
    },
    "Invalid door.",
  );
  const page = (init: RequestInit & { path?: string } = {}) =>
    new Request(`https://share.example.test${init.path ?? "/api/x"}`, {
      ...init,
      headers: { host: "share.example.test", ...init.headers },
    });
  const write = {
    method: "POST",
    body: "{}",
    headers: { origin: "https://share.example.test", "content-type": "application/json" },
  };
  expect(door.admits(page(write))).toBe(true);
  expect(door.admits(page())).toBe(true);
  for (const refused of [
    { ...write, path: "/api/x?y=1" },
    { ...write, headers: { ...write.headers, origin: "https://sibling.share.example.test" } },
    { ...write, headers: { ...write.headers, "content-type": "text/plain" } },
    { ...write, headers: { ...write.headers, "sec-fetch-site": "cross-site" } },
    { headers: { host: "other.example.test" } },
    { headers: { "sec-fetch-site": "cross-site" } },
    { signal: AbortSignal.abort() },
    { ...write, method: "PUT", headers: { ...write.headers, origin: "https://sibling.test" } },
  ] as Array<RequestInit & { path?: string }>)
    expect(door.admits(page(refused))).toBe(false);

  const sent = door.relayRequest("/sync/x?y=1", {
    method: "POST",
    signal: new AbortController().signal,
    cookie: "session=a",
    body: "{}",
    authorization: "DohcOwner w",
  });
  expect(sent.url).toBe("http://relay.invalid/sync/x?y=1");
  expect(sent.redirect).toBe("manual");
  expect([...sent.headers]).toEqual([
    ["authorization", "DohcOwner w"],
    ["content-type", "application/json"],
    ["cookie", "session=a"],
    ["origin", "https://share.example.test"],
    ["x-dohc-relay-exchange-key", "door-exchange-key-at-least-32-characters"],
  ]);
  expect(() =>
    createAccountDoor(
      {
        relayUrl: "http://relay.invalid",
        publicOrigin: "http://share.example.test",
        exchangeKey: "k".repeat(32),
      },
      "Invalid door.",
    ),
  ).toThrow("Invalid door.");
});
