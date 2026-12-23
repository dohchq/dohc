import { describe, expect, it } from "vitest";
import {
  buildCanvasInvitationUrl,
  buildConnectServerUrl,
  buildShareHandoffUrl,
  buildWorkLinkHandoffUrl,
  canvasInvitationPageUrl,
  canvasInvitationPathShareId,
  parseCanvasInvitationUrl,
  parseConnectServerUrl,
  parseShareHandoffUrl,
  parseWorkLinkHandoffUrl,
} from "./deepLinks";

const code = "aB_9-".repeat(8) + "aB_";
const relayUrl = "https://relay.example";

describe("public deep-link contract", () => {
  it("keeps the URL already emitted by share-web", () => {
    const saved = `dohc://open/${code}?relay=https%3A%2F%2Frelay.example`;
    expect(buildShareHandoffUrl(code, relayUrl)).toBe(saved);
    expect(parseShareHandoffUrl(saved)).toEqual({ code, relayUrl });
  });

  it("round-trips a canonical relay coordinate", () => {
    for (const relay of [
      "http://localhost:3000",
      "https://relay.example/base%20path",
      "https://relay.example:8443/path",
    ]) {
      expect(parseShareHandoffUrl(buildShareHandoffUrl(code, relay))).toEqual({
        code,
        relayUrl: relay,
      });
    }
  });

  it("refuses an invalid code", () => {
    for (const value of [
      "",
      "bad/code",
      "a".repeat(42),
      "a".repeat(44),
      `${code}\n`,
      "a".repeat(42) + "K",
    ]) {
      expect(() => buildShareHandoffUrl(value, relayUrl)).toThrow("invalid handoff code");
    }
  });

  it("refuses an invalid relay coordinate", () => {
    for (const relay of [
      "",
      "https://Relay.Example/",
      "https://user:pass@relay.example",
      "https://relay.example?q=secret",
      "https://relay.example#secret",
      "file:///tmp/relay",
    ]) {
      expect(() => buildShareHandoffUrl(code, relay)).toThrow("invalid handoff relay coordinate");
    }
  });

  it("does not accept an internal tab id", () => {
    for (const path of [
      "dohc://graph",
      "dohc://chats",
      "dohc://app/trip",
      "tab://graph",
      "tab://chats",
      `tab://open/${code}?relay=https%3A%2F%2Frelay.example`,
    ]) {
      expect(parseShareHandoffUrl(path)).toBeNull();
    }
  });
});

describe("work link deep links", () => {
  const server = "https://dohc.example";

  it("builds and parses the open-in-dohc URL for a work link", () => {
    const url = `dohc://l/${code}?server=https%3A%2F%2Fdohc.example`;
    expect(buildWorkLinkHandoffUrl({ server, reference: code })).toBe(url);
    expect(parseWorkLinkHandoffUrl(url)).toEqual({ server, reference: code });
    expect(parseWorkLinkHandoffUrl(`DOHC://L/${code}?server=https%3A%2F%2Fdohc.example`)).toEqual({
      server,
      reference: code,
    });
  });

  it.each(["http://localhost:3000", "https://dohc.example:8443"])(
    "round-trips a server origin: %s",
    (origin) => {
      expect(
        parseWorkLinkHandoffUrl(buildWorkLinkHandoffUrl({ server: origin, reference: code })),
      ).toEqual({ server: origin, reference: code });
    },
  );

  it("refuses a server that is not a canonical origin", () => {
    for (const origin of [
      "",
      "https://dohc.example/",
      "https://dohc.example/base",
      "https://Dohc.Example",
      "https://user:pass@dohc.example",
      "https://dohc.example:443",
      "file:///tmp",
    ]) {
      expect(() => buildWorkLinkHandoffUrl({ server: origin, reference: code })).toThrow(
        "invalid work link server",
      );
    }
  });

  it("refuses an invalid reference", () => {
    for (const reference of ["", "a".repeat(42), "a".repeat(44), `${code}\n`]) {
      expect(() => buildWorkLinkHandoffUrl({ server, reference })).toThrow(
        "invalid work reference",
      );
    }
  });

  it("refuses a malformed work link deep link", () => {
    for (const raw of [
      `dohc://l/${code}?server=https://dohc.example`,
      `dohc://l/${code}?server=https%3a%2f%2fdohc.example`,
      `dohc://l/${code}?server=https%3A%2F%2Fdohc.example%2F`,
      `dohc://l/${code}?server=https%3A%2F%2Fdohc.example&x=1`,
      `dohc://l/${code}?server=https%3A%2F%2Fdohc.example#x`,
      `dohc://l/${code}?relay=https%3A%2F%2Fdohc.example`,
      `dohc://open/${code}?server=https%3A%2F%2Fdohc.example`,
      `dohc://l/${code}/?server=https%3A%2F%2Fdohc.example`,
      `dohc://l/${code}?server=%E0%A4%A`,
      ` dohc://l/${code}?server=https%3A%2F%2Fdohc.example`,
    ]) {
      expect(parseWorkLinkHandoffUrl(raw)).toBeNull();
    }
  });

  it("keeps the two hosts apart", () => {
    expect(parseShareHandoffUrl(buildWorkLinkHandoffUrl({ server, reference: code }))).toBeNull();
    expect(parseWorkLinkHandoffUrl(buildShareHandoffUrl(code, relayUrl))).toBeNull();
  });
});

describe("connect server deep links", () => {
  it("names the server a person asked dohc to connect to", () => {
    const url = "dohc://connect?server=https%3A%2F%2Fdrive.dohc.computer";
    expect(buildConnectServerUrl("https://drive.dohc.computer")).toBe(url);
    expect(parseConnectServerUrl(url)).toBe("https://drive.dohc.computer");
    expect(parseConnectServerUrl("DOHC://Connect/?server=https%3A%2F%2Fdrive.dohc.computer")).toBe(
      "https://drive.dohc.computer",
    );
    expect(parseConnectServerUrl(buildConnectServerUrl("http://localhost:4100"))).toBe(
      "http://localhost:4100",
    );
  });

  it("refuses connect server URLs it cannot use", () => {
    for (const url of [
      "dohc://connect?server=https%3A%2F%2Fdrive.dohc.computer%2F",
      "dohc://connect?server=https://drive.dohc.computer",
      "dohc://connect?server=https%3A%2F%2Fu%3Ap%40drive.dohc.computer",
      "dohc://connect?server=javascript%3Aalert(1)",
      "dohc://connect?server=https%3A%2F%2Fdrive.dohc.computer&next=x",
      "dohc://connect?server=%E0%A4%A",
      "dohc://connect/x?server=https%3A%2F%2Fdrive.dohc.computer",
      "dohc://open?server=https%3A%2F%2Fdrive.dohc.computer",
      "other://connect?server=https%3A%2F%2Fdrive.dohc.computer",
    ]) {
      expect(parseConnectServerUrl(url)).toBeNull();
    }
  });

  it("refuses to build a link for an address that is not an origin", () => {
    expect(() => buildConnectServerUrl("https://drive.dohc.computer/account")).toThrow();
  });
});

describe("canvas invitations", () => {
  const shareId = "3f0c1b9e-6a44-4a57-9a53-0f1c5f0d2b11";
  const serverUrl = "https://drive.example";
  const url = `dohc://canvas/${shareId}?server=https%3A%2F%2Fdrive.example`;

  it("names the share and its server, and nothing that grants access", () => {
    expect(buildCanvasInvitationUrl({ shareId, serverUrl })).toBe(url);
    expect(parseCanvasInvitationUrl(url)).toEqual({ shareId, serverUrl });
    expect(parseCanvasInvitationUrl(url.replace("dohc://canvas", "DOHC://Canvas"))).toEqual({
      shareId,
      serverUrl,
    });
  });

  it("refuses anything but a share and a plain server address", () => {
    for (const bad of [
      `${url}&next=x`,
      `${url}#x`,
      `${url}\n`,
      `dohc://canvas/${shareId}`,
      "dohc://canvas/?server=https%3A%2F%2Fdrive.example",
      "dohc://canvas/UPPER?server=https%3A%2F%2Fdrive.example",
      `dohc://canvas/${"a".repeat(129)}?server=https%3A%2F%2Fdrive.example`,
      `dohc://canvas/${shareId}/x?server=https%3A%2F%2Fdrive.example`,
      `dohc://canvas/${shareId}?server=https://drive.example`,
      `dohc://canvas/${shareId}?server=https%3A%2F%2Fu%3Ap%40drive.example`,
      `dohc://canvas/${shareId}?server=https%3A%2F%2Fdrive.example%2Fpath`,
      `dohc://canvas/${shareId}?server=javascript%3Aalert(1)`,
      `dohc://canvas/${shareId}?server=%E0%A4%A`,
      `other://canvas/${shareId}?server=https%3A%2F%2Fdrive.example`,
      `dohc://open/${shareId}?server=https%3A%2F%2Fdrive.example`,
    ])
      expect(parseCanvasInvitationUrl(bad), bad).toBeNull();
    expect(() => buildCanvasInvitationUrl({ shareId: "../x", serverUrl })).toThrow();
  });

  it("gives the page at the server that holds the share", () => {
    const page = `${serverUrl}/s/canvas/${shareId}`;
    expect(canvasInvitationPageUrl({ shareId, serverUrl })).toBe(page);
    expect(canvasInvitationPathShareId(new URL(page).pathname)).toBe(shareId);
    expect(canvasInvitationPageUrl({ shareId: "../x", serverUrl })).toBeNull();
    expect(canvasInvitationPageUrl({ shareId, serverUrl: `${serverUrl}/base` })).toBeNull();
    for (const path of [`/s/canvas/${shareId}/`, "/s/canvas/", `/s/${shareId}`])
      expect(canvasInvitationPathShareId(path), path).toBeNull();
  });
});
