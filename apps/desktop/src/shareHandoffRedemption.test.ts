import {
  parseShareHandoffUrl,
  type ShareHandoffIntent,
} from "@dohc/workspace-contracts/deep-links";
import { describe, expect, it, vi } from "vitest";
import { createShareHandoffIntentSlot, type PendingShareIntent } from "./shareHandoffIngress";

const CODE_A = "A".repeat(43);
const RELAY_A = "https://relay-a.example";
interface TestCredentials {
  serverUrl: string;
  relayUrl?: string;
  email: string;
  token: string;
  userId: string;
}

const CREDENTIALS_A: TestCredentials = {
  serverUrl: "https://cloud.example",
  relayUrl: "https://relay-a.example/",
  email: "account-a@dohc.test",
  token: "bearer-a",
  userId: "user-a",
};
const CREDENTIALS_B: TestCredentials = {
  serverUrl: "https://cloud.example",
  relayUrl: "https://relay-b.example",
  email: "account-b@dohc.test",
  token: "bearer-b",
  userId: "user-b",
};
const CREDENTIALS_SAME_RELAY_B: TestCredentials = {
  ...CREDENTIALS_B,
  relayUrl: "https://relay-a.example",
};

function intentFor(value: string, relayUrl = RELAY_A): ShareHandoffIntent {
  const parsed = parseShareHandoffUrl(`dohc://open/${value}?relay=${encodeURIComponent(relayUrl)}`);
  if (!parsed) throw new Error("test handoff code is invalid");
  return parsed;
}

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function harness(options?: { credentials?: TestCredentials | null; fetch?: typeof fetch }) {
  const module = await import("./shareHandoffRedemption");
  const intentSlot = createShareHandoffIntentSlot();
  const settledCodes: string[] = [];
  const intent = {
    ...intentSlot,
    settle(value: PendingShareIntent) {
      const settled = intentSlot.settle(value);
      if (settled && "code" in value) settledCodes.push(value.code);
      return settled;
    },
  };
  let credentials = options?.credentials ?? null;
  let credentialGeneration = 0;
  const statuses: Array<{
    status: string;
    statusId?: string;
    shareId?: string;
    email?: string;
  }> = [];
  let nextStatusId = 0;
  const fetchImpl = options?.fetch ?? vi.fn<typeof fetch>();
  const handleUnauthorized = vi.fn(async (requestCredentials: TestCredentials) => {
    if (
      credentials?.serverUrl !== requestCredentials.serverUrl ||
      credentials.userId !== requestCredentials.userId ||
      credentials.token !== requestCredentials.token
    ) {
      return false;
    }
    credentials = null;
    credentialGeneration += 1;
    return true;
  });
  const coordinator = module.createShareHandoffRedemptionCoordinator({
    intent,
    createStatusId: () => `status-${++nextStatusId}`,
    credentialSnapshot: () => ({ credentials, generation: credentialGeneration }),
    fetch: fetchImpl,
    handleUnauthorized,
    publishStatus: (status) => statuses.push(status),
  });
  return {
    coordinator,
    fetchImpl,
    intent,
    settledCodes,
    statuses,
    handleUnauthorized,
    offer(value: string, relayUrl = RELAY_A) {
      intent.offer(intentFor(value, relayUrl));
      coordinator.pendingCodeChanged();
    },
    invite(shareId: string, serverUrl = RELAY_A) {
      intent.offer({ shareId, serverUrl });
      coordinator.pendingCodeChanged();
    },
    setCredentials(next: TestCredentials | null, settled = true) {
      credentials = next;
      credentialGeneration += 1;
      coordinator.credentialsChanged(settled);
    },
    credentials: () => credentials,
  };
}

function success(shareId = "share-redeemed"): Response {
  return response(200, {
    ok: true,
    shareId,
    grantId: "grant-redeemed",
    access: "view",
  });
}

describe("share handoff redemption coordinator", () => {
  it("refuses a different issuer relay before acceptance without fetching", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const h = await harness({ credentials: CREDENTIALS_B, fetch: fetchImpl });

    h.offer(CODE_A, RELAY_A);

    expect(h.coordinator.status()).toEqual({
      status: "failed-wrong-server",
      statusId: "status-1",
      linkRelayUrl: RELAY_A,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    h.coordinator.accept("status-1");
    h.coordinator.retry();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not carry retry acceptance across a credential change", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response(429, { ok: false }))
      .mockResolvedValueOnce(success());
    const h = await harness({ credentials: CREDENTIALS_A, fetch: fetchImpl });

    h.offer(CODE_A);
    h.coordinator.accept("status-1");
    await vi.waitFor(() => {
      expect(h.coordinator.status()).toEqual({
        status: "failed-busy",
        statusId: "status-1",
      });
    });

    h.setCredentials(CREDENTIALS_SAME_RELAY_B);
    expect(h.coordinator.status()).toEqual({
      status: "waiting-for-acceptance",
      statusId: "status-2",
      email: "account-b@dohc.test",
    });
    h.coordinator.retry();
    h.coordinator.accept("status-1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    h.coordinator.accept("status-2");
    await vi.waitFor(() => expect(h.coordinator.status().status).toBe("done"));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("publishes only the bounded status union, never relay detail or authority", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      response(404, {
        code: CODE_A,
        grantId: "secret-grant",
        token: "secret-token",
        relayUrl: "https://secret-relay.example",
        detail: "raw response detail",
      }),
    );
    const h = await harness({ credentials: CREDENTIALS_A, fetch: fetchImpl });

    h.offer(CODE_A);
    h.coordinator.accept("status-1");
    await vi.waitFor(() => expect(h.coordinator.status().status).toBe("failed-refused"));

    const serialized = JSON.stringify(h.statuses);
    expect(serialized).not.toContain(CODE_A);
    expect(serialized).not.toContain("secret-grant");
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain("secret-relay");
    expect(serialized).not.toContain("raw response detail");
  });
});

describe("a canvas invitation", () => {
  const invitation = { serverUrl: RELAY_A };

  it("waits through signing in, the wrong server and the wrong account, asking the relay nothing", async () => {
    const h = await harness();
    h.invite("share-1");
    expect(h.coordinator.status()).toEqual({
      status: "waiting-for-sign-in",
      statusId: "status-1",
      invitation,
    });
    h.setCredentials(CREDENTIALS_B);
    expect(h.coordinator.status()).toEqual({
      status: "failed-wrong-server",
      statusId: "status-1",
      linkRelayUrl: RELAY_A,
      invitation,
    });
    h.setCredentials(CREDENTIALS_A);
    expect(h.coordinator.status()).toEqual({
      status: "done",
      statusId: "status-1",
      shareId: "share-1",
      invitation: { ...invitation, email: "account-a@dohc.test" },
    });
    h.setCredentials(null);
    expect(h.coordinator.status().status).toBe("waiting-for-sign-in");
    h.setCredentials(CREDENTIALS_SAME_RELAY_B);
    expect(h.coordinator.status()).toMatchObject({
      status: "done",
      invitation: { email: "account-b@dohc.test" },
    });
    h.coordinator.accept("status-1");
    h.coordinator.retry();
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(h.intent.snapshot().intent).not.toBeNull();
  });

  it("stays put while a session is read again, and ends when the person dismisses it", async () => {
    const h = await harness({ credentials: CREDENTIALS_A });
    h.invite("share-1");
    const shown = h.statuses.length;
    h.setCredentials(null, false);
    h.setCredentials({ ...CREDENTIALS_A });
    expect(h.statuses).toHaveLength(shown);
    h.coordinator.dismiss("status-1");
    expect(h.coordinator.status()).toEqual({ status: "idle" });
    expect(h.intent.snapshot().intent).toBeNull();
    h.setCredentials({ ...CREDENTIALS_A });
    expect(h.coordinator.status()).toEqual({ status: "idle" });
  });
});
