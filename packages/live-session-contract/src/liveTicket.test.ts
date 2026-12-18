import { describe, expect, it } from "vitest";
import {
  parseLiveTicketClaims,
  parseLiveTicketAudience,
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

describe("shared live-ticket audience", () => {
  it.each([
    "https://share.example.test/",
    "https://share.example.test:443",
    "HTTPS://share.example.test",
    "https://user@share.example.test",
    "https://share.example.test?query",
    "null",
    null,
    "https://" + "a".repeat(2048),
  ])("refuses noncanonical audience %s", (value) => {
    expect(() => parseLiveTicketAudience(value)).toThrow(TypeError);
  });
});

describe("shared live-ticket claims", () => {
  it("owns the named authority and canonical binding without retaining input aliases", () => {
    const input = {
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
        currentPath: "notes//./owner.md",
        selectorPaths: ["z/other.md", "notes\\owner.md", "notes/owner.md"],
        restoreFenceGeneration: 7,
      },
      hostEpoch: 2,
      mintedAtMs: 1_000,
      expiresAtMs: 31_000,
    };
    const parsed = parseLiveTicketClaims(input);

    input.ticketId = "changed-ticket";
    input.authority.principalId = "changed-user";
    input.binding.objectId = "changed-object";
    input.binding.selectorPaths.splice(0, input.binding.selectorPaths.length, "changed.md");

    expect(parsed).toEqual({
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
        selectorPaths: ["notes/owner.md", "z/other.md"],
        restoreFenceGeneration: 7,
      },
      hostEpoch: 2,
      mintedAtMs: 1_000,
      expiresAtMs: 31_000,
    });
  });
});

describe("live-ticket token representation", () => {
  const token = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";

  it.each([
    null,
    undefined,
    1,
    {},
    new String(token),
    "",
    token.slice(1),
    token + "0",
    token.toUpperCase(),
    " " + token,
    token + " ",
    token + "\n",
    token + "\r\n",
    token.slice(0, 63) + "\n",
    token.slice(0, 63) + "g",
    "0x" + token,
  ])("refuses malformed token %# without normalization", (value) => {
    expect(() => parseLiveTicketToken(value)).toThrow(TypeError);
  });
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

  it("uses canonical identifier, authority, binding, and epoch bounds", () => {
    const input = claim();
    input.ticketId = "é".repeat(256);
    expect(parseLiveTicketClaims(input).ticketId).toBe(input.ticketId);
    for (const ticketId of ["", "é".repeat(256) + "a", "x\u0000", "x\ud800", "x\udfff"]) {
      expect(() => parseLiveTicketClaims({ ...claim(), ticketId })).toThrow();
    }
    for (const hostEpoch of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, "2"]) {
      expect(() => parseLiveTicketClaims({ ...claim(), hostEpoch })).toThrow();
    }
    expect(() =>
      parseLiveTicketClaims({
        ...claim(),
        authority: { ...claim().authority, grantGeneration: 0 },
      }),
    ).toThrow();
    expect(() =>
      parseLiveTicketClaims({
        ...claim(),
        binding: { ...claim().binding, currentPath: "../outside.md" },
      }),
    ).toThrow();
  });
});

describe("live-ticket audience and time", () => {
  it.each([
    null,
    123,
    "https://example.test/",
    "https://example.test/path",
    "https://example.test?x",
    "https://example.test#x",
    "https://user:password@example.test",
    "https://example.test:443",
    "HTTPS://example.test",
    "https://EXAMPLE.test",
    " https://example.test",
    "https://example.test\n",
    "https://example.test\u007f",
    "https://\ud800.test",
    "https://\udfff.test",
    "https://é.test",
    "file:///tmp",
    "ws://example.test",
    "null",
    "",
  ])("refuses noncanonical or malformed audience %#", (audience) => {
    expect(() => parseLiveTicketClaims({ ...claim(), audience })).toThrow(TypeError);
  });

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

describe("live-ticket descriptor snapshots", () => {
  for (const location of ["claims", "authority", "binding"] as const) {
    it(`refuses inherited, extra, missing, and accessor ${location} fields without calling getters`, () => {
      const fields = Object.keys(location === "claims" ? claim() : claim()[location]);
      for (const field of fields) {
        for (const kind of ["missing", "inherited", "accessor"] as const) {
          const input = claim();
          const target: Record<string, unknown> = location === "claims" ? input : input[location];
          const value = target[field];
          delete target[field];
          let getterCalls = 0;
          if (kind === "inherited") Object.setPrototypeOf(target, { [field]: value });
          if (kind === "accessor")
            Object.defineProperty(target, field, {
              enumerable: true,
              get() {
                getterCalls += 1;
                return value;
              },
            });
          expect(() => parseLiveTicketClaims(input)).toThrow(TypeError);
          expect(getterCalls).toBe(0);
        }
      }
      for (const extra of ["extra", Symbol("extra")]) {
        const input = claim();
        const target = location === "claims" ? input : input[location];
        Object.defineProperty(target, extra, { value: 1 });
        expect(() => parseLiveTicketClaims(input)).toThrow(TypeError);
      }
    });
  }

  it("rejects sparse, inherited, accessor, and extra selector entries", () => {
    for (const kind of ["sparse", "inherited", "accessor", "extra", "symbol"] as const) {
      const input = claim();
      const selectors = input.binding.selectorPaths;
      let calls = 0;
      // oxlint-disable-next-line typescript/no-array-delete -- the test needs a sparse array
      if (["sparse", "inherited", "accessor"].includes(kind)) delete selectors[0];
      if (kind === "inherited") Object.setPrototypeOf(selectors, { 0: "notes/owner.md" });
      if (kind === "accessor")
        Object.defineProperty(selectors, "0", {
          get() {
            calls += 1;
            return "notes/owner.md";
          },
        });
      if (kind === "extra") Object.defineProperty(selectors, "extra", { value: "notes/owner.md" });
      if (kind === "symbol") Object.defineProperty(selectors, Symbol("extra"), { value: true });
      expect(() => parseLiveTicketClaims(input)).toThrow(TypeError);
      expect(calls).toBe(0);
    }
    for (const selectorPaths of [[], Array(101).fill("notes/owner.md")]) {
      expect(() =>
        parseLiveTicketClaims({ ...claim(), binding: { ...claim().binding, selectorPaths } }),
      ).toThrow(TypeError);
    }
  });
});
