import { parseAppExternalDeclaration } from "@dohc/security-contract/app-external";
import {
  loopbackDeclaredHttpsTransport,
  type DeclaredHttpsTransport,
  type SafeOutboundRequest,
} from "@dohc/service-http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createLocalAppExternal } from "./localAppExternal";
import type { LocalWorkspaceSecretStore } from "./localWorkspaceSecretStore";

const KEY = "phx_live_secret";
const [operation] = parseAppExternalDeclaration({
  insights: {
    method: "GET",
    url: "https://us.posthog.com/api/projects/{{project}}/insights/",
    params: { project: { type: "integer", min: 1, max: 999 } },
    secret: { name: "POSTHOG_KEY", header: "Authorization", prefix: "Bearer " },
  },
});

function secrets(
  summary: { usage?: "http-header" | "http-url"; allowedHosts?: string[] } | null,
  canKeep = true,
) {
  const read = vi.fn(async () =>
    summary === null
      ? null
      : {
          summary: {
            name: "POSTHOG_KEY",
            usage: summary.usage ?? "http-header",
            allowedHosts: summary.allowedHosts ?? ["us.posthog.com"],
            generation: 1,
            createdAtMs: 0,
            updatedAtMs: 0,
          },
          value: KEY,
        },
  );
  return {
    store: {
      canKeep: () => canKeep,
      readSecretForExecution: read,
    } as unknown as LocalWorkspaceSecretStore,
    read,
  };
}

function transport(gate?: Promise<void>) {
  const sent: SafeOutboundRequest[] = [];
  const value: DeclaredHttpsTransport = {
    resolve: async (url) => ({
      href: url,
      url: new URL(url),
      canonicalHost: "us.posthog.com",
      address: "1.1.1.1",
      family: 4,
    }),
    read: async (request) => {
      sent.push(request);
      await gate;
      return {
        status: 200,
        contentType: "application/json",
        contentEncoding: null,
        body: Buffer.from('{"results":[1]}'),
      };
    },
  };
  return { value, sent };
}

const call = (
  options: Partial<Parameters<typeof createLocalAppExternal>[0]>,
  input: unknown = { project: 7 },
) =>
  createLocalAppExternal({
    workspaceId: "ws",
    secrets: secrets({}).store,
    unavailable: () => null,
    transport: transport().value,
    ...options,
  }).call(operation!, input, new AbortController().signal, () => {});

describe("local app outside calls", () => {
  it("sends the declared request with the secret in its header", async () => {
    const t = transport();
    const s = secrets({});
    await expect(call({ transport: t.value, secrets: s.store })).resolves.toEqual({
      status: 200,
      data: { results: [1] },
    });
    expect(s.read).toHaveBeenCalledWith("ws", "POSTHOG_KEY");
    expect(t.sent[0]!.destination.href).toBe("https://us.posthog.com/api/projects/7/insights/");
    expect(t.sent[0]!.headers.Authorization).toBe(`Bearer ${KEY}`);
  });

  it.each([
    [{ secrets: secrets(null).store }, "isn't in Settings > Secrets"],
    [{ secrets: secrets({ usage: "http-url" }).store }, "is a webhook address"],
  ])("refuses before sending when the secret can't be used: %#", async (options, message) => {
    const t = transport();
    await expect(call({ ...options, transport: t.value })).rejects.toMatchObject({
      name: "AppBackendRuntimeError",
      message: expect.stringContaining(message),
    });
    expect(t.sent).toHaveLength(0);
  });

  it("sends a Stripe Checkout form over HTTP with its idempotency key", async () => {
    const seen: {
      method?: string;
      url?: string;
      headers?: Record<string, unknown>;
      body?: string;
    } = {};
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        Object.assign(seen, {
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"id":"cs_test_1","url":"https://checkout.stripe.com/c/pay/cs_test_1"}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const [checkout] = parseAppExternalDeclaration({
        checkout: {
          method: "POST",
          url: "https://api.stripe.com/v1/checkout/sessions",
          bodyFormat: "form",
          headers: { "Idempotency-Key": "checkout-{{order}}" },
          body: {
            mode: "payment",
            "line_items[0][price]": "{{price}}",
            "line_items[0][quantity]": 1,
            success_url: "https://shop.example/paid?session={CHECKOUT_SESSION_ID}&order={{order}}",
            customer_email: "{{email}}",
          },
          params: {
            order: { type: "string", maxLength: 64 },
            price: { type: "enum", values: ["price_basic"] },
            email: { type: "string", maxLength: 254, optional: true },
          },
          secret: { name: "STRIPE_KEY", header: "Authorization", prefix: "Bearer " },
        },
      });
      const run = createLocalAppExternal({
        workspaceId: "ws",
        secrets: secrets({ allowedHosts: ["api.stripe.com"] }).store,
        unavailable: () => null,
        transport: loopbackDeclaredHttpsTransport(
          `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        ),
      });
      await expect(
        run.call(
          checkout!,
          { order: "A-17", price: "price_basic" },
          new AbortController().signal,
          () => {},
        ),
      ).resolves.toEqual({
        status: 200,
        data: { id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" },
      });
      expect(seen).toMatchObject({
        method: "POST",
        url: "/v1/checkout/sessions",
        headers: {
          authorization: `Bearer ${KEY}`,
          "content-type": "application/x-www-form-urlencoded",
          "idempotency-key": "checkout-A-17",
          "x-dohc-test-host": "api.stripe.com",
        },
      });
      expect(seen.body).toBe(
        "mode=payment&line_items%5B0%5D%5Bprice%5D=price_basic&line_items%5B0%5D%5Bquantity%5D=1" +
          "&success_url=https%3A%2F%2Fshop.example%2Fpaid%3Fsession%3D%7BCHECKOUT_SESSION_ID%7D%26order%3DA-17",
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("refuses before sending when the approval ends while the secret is read", async () => {
    const t = transport();
    const run = createLocalAppExternal({
      workspaceId: "ws",
      secrets: secrets({}).store,
      unavailable: () => null,
      transport: t.value,
    });
    const ended = () => {
      throw new Error("This app's approval changed.");
    };
    await expect(
      run.call(operation!, { project: 7 }, new AbortController().signal, ended),
    ).rejects.toThrow("approval changed");
    expect(t.sent).toHaveLength(0);
  });

  it("refuses input outside the declaration as the app's refusal", async () => {
    await expect(call({}, { project: "7/../admin" })).rejects.toMatchObject({
      refusal: { code: "external_input" },
    });
  });
});
