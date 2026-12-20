import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { loopbackTestTransports } from "./loopbackTestTransports";

describe("loopback test transports", () => {
  it("are off unless NODE_ENV is test and a test origin is given", () => {
    for (const [nodeEnv, origin] of [
      ["production", "http://127.0.0.1:4100"],
      ["development", "http://127.0.0.1:4100"],
      [undefined, "http://127.0.0.1:4100"],
      ["test", undefined],
      ["test", ""],
    ] as const)
      expect(loopbackTestTransports(nodeEnv, origin), `${nodeEnv} ${origin}`).toEqual({});
  });

  it("send an outbound webhook to the test origin when on", async () => {
    const received: string[] = [];
    const server = createServer((request, response) => {
      received.push(`${request.method} ${request.url} ${request.headers["x-dohc-test-host"]}`);
      response.writeHead(200).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const on = loopbackTestTransports("test", `http://127.0.0.1:${port}`);
      const destination = await on.resolveOutboundDestination!("https://hooks.example.test/stock");
      const status = await on.sendOutboundRequest!({
        destination,
        method: "POST",
        headers: {},
        body: Buffer.from("{}"),
        timeoutMs: 5_000,
        maxResponseBytes: 1_024,
        rejectRedirects: true,
      });
      expect(status).toBe(200);
      expect(received).toEqual(["POST /stock hooks.example.test"]);
      await expect(on.resolveOutboundDestination!("http://hooks.example.test/")).rejects.toThrow();
    } finally {
      server.close();
    }
  });
});
