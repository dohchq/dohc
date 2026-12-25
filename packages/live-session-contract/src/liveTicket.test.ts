import { describe, expect, it } from "vitest";
import {
  parseLiveTicketClaims,
  parseLiveTicketToken,
  parseRedeemedLiveTicket,
} from "./liveTicket.js";

function claim() {
  return {
    ticketId: "ticket-1",
    audience: "https://share.example.test",
    authority: {
      principalKind: "named",
      principalId: "user-1",
      grantId: "grant-1",
      grantGeneration: 3,
    },
    binding: {
      workspaceId: "workspace-1",
      mainVersionId: "main",
      objectId: "object-1",
      lineageClaimId: "lineage-1",
      currentPath: "notes/owner.md",
      selectorPaths: ["notes/owner.md"],
      restoreFenceGeneration: 7,
    },
    hostEpoch: 2,
    mintedAtMs: 1_000,
    expiresAtMs: 31_000,
  };
}

describe("live-ticket token representation", () => {
  const token = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

  it.each([token.slice(1), token + "\n"])(
    "refuses malformed token %# without normalization",
    (value) => {
      expect(() => parseLiveTicketToken(value)).toThrow(TypeError);
    },
  );
});

describe("live-ticket authority and coordinates", () => {
  it("lets only an owner's ticket end before 30 s, and never after", () => {
    const owner = {
      principalKind: "owner",
      principalId: "owner-1",
      grantId: null,
      grantGeneration: null,
    };
    const { mintedAtMs } = claim();
    for (const lifetime of [1, 29_999, 30_000])
      expect(
        parseLiveTicketClaims({ ...claim(), authority: owner, expiresAtMs: mintedAtMs + lifetime })
          .expiresAtMs,
      ).toBe(mintedAtMs + lifetime);
    for (const lifetime of [0, -1, 30_001])
      expect(() =>
        parseLiveTicketClaims({ ...claim(), authority: owner, expiresAtMs: mintedAtMs + lifetime }),
      ).toThrow(TypeError);
    expect(() => parseLiveTicketClaims({ ...claim(), expiresAtMs: mintedAtMs + 29_999 })).toThrow(
      TypeError,
    );
  });
});

describe("live-ticket audience and time", () => {
  it.each(["https://example.test/path", "https://user:password@example.test", "ws://example.test"])(
    "refuses noncanonical or malformed audience %#",
    (audience) => {
      expect(() => parseLiveTicketClaims({ ...claim(), audience })).toThrow(TypeError);
    },
  );

  it("enforces safe exact lifetime and inclusive issue/exclusive expiry redemption", () => {
    for (const mintedAtMs of [0, Number.MAX_SAFE_INTEGER - 30_000]) {
      const input = { ...claim(), mintedAtMs, expiresAtMs: mintedAtMs + 30_000 };
      expect(parseLiveTicketClaims(input).expiresAtMs).toBe(input.expiresAtMs);
      for (const redeemedAtMs of [mintedAtMs, input.expiresAtMs - 1]) {
        expect(parseRedeemedLiveTicket({ ...input, redeemedAtMs }).redeemedAtMs).toBe(redeemedAtMs);
      }
      expect(() => parseRedeemedLiveTicket({ ...input, redeemedAtMs: input.expiresAtMs })).toThrow(
        TypeError,
      );
      expect(() => parseRedeemedLiveTicket({ ...input, redeemedAtMs: mintedAtMs - 1 })).toThrow(
        TypeError,
      );
    }
    expect(() =>
      parseLiveTicketClaims({
        ...claim(),
        mintedAtMs: Number.MAX_SAFE_INTEGER - 29_999,
        expiresAtMs: Number.MAX_SAFE_INTEGER,
      }),
    ).toThrow(TypeError);
    for (const expiresAtMs of [30_999, 31_001]) {
      expect(() => parseLiveTicketClaims({ ...claim(), expiresAtMs })).toThrow(TypeError);
    }
    for (const field of ["mintedAtMs", "expiresAtMs", "redeemedAtMs"]) {
      for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1000", null]) {
        expect(() =>
          parseRedeemedLiveTicket({ ...claim(), redeemedAtMs: 1_000, [field]: value }),
        ).toThrow(TypeError);
      }
    }
  });
});
