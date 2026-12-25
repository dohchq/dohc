import { expect, it, vi } from "vitest";
import { createLiveTickets } from "./liveTickets.js";
import { audience, binding, fixture, key, report, scope } from "./liveTickets.test-helper.js";
import { hashLiveTicketToken } from "./liveTicketSecurity.js";
import { LiveTicketFailure } from "./liveOpenRefusalLog";

it("mints one server-derived live ticket and redeems it exactly once", async () => {
  const state = await fixture();
  try {
    const entropy = vi.fn(() => new Uint8Array(32).fill(1));
    const service = createLiveTickets({
      storage: state.storage,
      audience,
      key,
      entropy,
      newTicketId: () => "ticket-1",
      hostReports: { currentBinding: async () => report },
    });
    const minted = await service.mint({ objectId: binding.objectId }, scope);
    expect(minted).toEqual({ token: "01".repeat(32), expiresAtMs: 31000 });
    expect(entropy).toHaveBeenCalledExactlyOnceWith(32);
    expect(await service.redeem(minted!.token, scope)).toMatchObject({
      ticketId: "ticket-1",
      binding,
      authority: {
        principalKind: "named",
        principalId: scope.userId,
        grantId: scope.grantId,
        grantGeneration: 4,
      },
      redeemedAtMs: 1000,
    });
    expect(await service.redeem(minted!.token, scope)).toBeNull();
  } finally {
    await state.close();
  }
});

it("keeps storage failures internal and strips credential-bearing errors", async () => {
  const state = await fixture();
  try {
    const token = "01".repeat(32);
    const hash = hashLiveTicketToken(token, key);
    const failure = new Error(`private ${token} ${hash}`);
    const service = createLiveTickets({
      storage: {
        mintLiveTicket: () => {
          throw failure;
        },
        readLiveTicketTarget: () => {
          throw failure;
        },
        resolveLiveObjectHostBinding: () => {
          throw failure;
        },
        redeemLiveTicket: () => {
          throw failure;
        },
      },
      audience,
      key,
      entropy: () => new Uint8Array(32).fill(1),
      hostReports: { currentBinding: async () => report },
    });
    for (const operation of [
      () => service.mint({ objectId: binding.objectId }, scope),
      () => service.redeem(token, scope),
    ]) {
      const error = await operation().catch((value) => value as Error);
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error("Expected an internal failure");
      expect(String(error)).toBe("Error: Live-ticket operation failed.");
      expect(error.stack).not.toContain(token);
      expect(error.stack).not.toContain(hash);
      const serialized = JSON.stringify(error, Object.getOwnPropertyNames(error));
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain(hash);
      expect(error.cause).toBeUndefined();
      if (error instanceof LiveTicketFailure) expect(error.words).toBe("Error");
    }
  } finally {
    await state.close();
  }
});
