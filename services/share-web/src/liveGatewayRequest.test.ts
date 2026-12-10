import { describe, expect, it } from "vitest";
import { createLiveGatewayRequestParser } from "./liveGatewayRequest";

const token = "ab".repeat(32);
const session = "abcdefghijkl";
const target = `/api/live?session=${session}`;
const protocol = `dohc-live-v1, dohc-live-ticket.${token}`;
const origin = "https://share.example.test";
const headers = [
  "Host",
  "share.example.test",
  "Origin",
  origin,
  "Sec-WebSocket-Protocol",
  protocol,
];
const parse = createLiveGatewayRequestParser({
  publicHosts: new Set(["share.example.test"]),
  publicOrigin: origin,
});

function request(rawHeaders = headers, url = target, method = "GET") {
  return { rawHeaders, url, method };
}

describe("live gateway raw request validation", () => {
  it.each(["Host", "Origin", "Sec-WebSocket-Protocol"])(
    "refuses missing, repeated, empty and comma-joined %s fields",
    (name) => {
      const index = headers.indexOf(name);
      const missing = headers.filter((_, i) => i !== index && i !== index + 1);
      expect(parse(request(missing))).toBeNull();
      expect(parse(request([...headers, name.toLowerCase(), headers[index + 1]!]))).toBeNull();
      for (const value of ["", `${headers[index + 1]},${headers[index + 1]}`]) {
        const changed = [...headers];
        changed[index + 1] = value;
        expect(parse(request(changed))).toBeNull();
      }
    },
  );

  it.each([
    ["hostile.example.test", origin],
    ["share.example.test", "https://hostile.example.test"],
    ["share.example.test", "https://SHARE.example.test"],
    ["share.example.test", `${origin}/`],
    ["share.example.test", "null"],
    ["share.example.test ", origin],
    ["share.example.test:443", origin],
  ])("refuses mismatched authority %s / %s", (host, suppliedOrigin) => {
    expect(
      parse(
        request([
          "Host",
          host,
          "Origin",
          suppliedOrigin,
          ...headers.slice(4),
          "Referer",
          origin,
          "X-Forwarded-Host",
          "share.example.test",
        ]),
      ),
    ).toBeNull();
  });

  it("does not accept a cookie credential or retain mutable host configuration", () => {
    expect(parse(request([...headers.slice(0, 4), "Cookie", `ticket=${token}`]))).toBeNull();
    const publicHosts = new Set(["share.example.test"]);
    const isolated = createLiveGatewayRequestParser({ publicHosts, publicOrigin: origin });
    publicHosts.clear();
    publicHosts.add("hostile.example.test");
    expect(isolated(request())).toEqual({ session, ticketToken: token });
    expect(isolated(request(["Host", "hostile.example.test", ...headers.slice(2)]))).toBeNull();
  });

  it.each([`${origin}/`, "HTTPS://share.example.test", "null", "https://other.example.test"])(
    "rejects invalid configured origin %s before requests",
    (publicOrigin) => {
      expect(() =>
        createLiveGatewayRequestParser({
          publicHosts: new Set(["share.example.test"]),
          publicOrigin,
        }),
      ).toThrow();
    },
  );
});

describe("the owner's live gateway", () => {
  const owner = createLiveGatewayRequestParser({
    publicHosts: new Set(["share.example.test"]),
    publicOrigin: origin,
    path: "/api/live/owner",
  });
  const page = `workspaceId=ws-1&objectId=object-1&lineageClaimId=${"c".repeat(64)}`;

  it("refuses another site and a missing ticket", () => {
    expect(
      owner(
        request(
          [
            "Host",
            "share.example.test",
            "Origin",
            "https://elsewhere.test",
            "Sec-WebSocket-Protocol",
            protocol,
          ],
          `/api/live/owner?${page}`,
        ),
      ),
    ).toBeNull();
    expect(
      owner(
        request(
          [
            "Host",
            "share.example.test",
            "Origin",
            origin,
            "Sec-WebSocket-Protocol",
            "dohc-live-v1",
          ],
          `/api/live/owner?${page}`,
        ),
      ),
    ).toBeNull();
  });
});
