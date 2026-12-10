import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { serveFetchHandler } from "@dohc/service-http";
import { describe, expect, it } from "vitest";
import { guardedByteResponse } from "./linkResponseStreams";

describe("guardedByteResponse", () => {
  it("sends no chunk after a change that commits once its guard has passed", async () => {
    let visible = true;
    // Whether access held when each chunk was cut, just before it went out.
    const sent: boolean[] = [];
    class Watched extends Uint8Array {
      override subarray(start?: number, end?: number): Uint8Array<ArrayBuffer> {
        sent.push(visible);
        return super.subarray(start, end);
      }
    }
    let refreshes = 0;
    const response = guardedByteResponse(
      new Watched(10),
      {},
      {
        register: () => () => undefined,
        release: () => undefined,
        terminatedMessage: "ended",
        refresh: async () => {
          refreshes++;
        },
        guard: () => {
          if (!visible) throw new Error("hidden");
          // A rule or membership change commits at the first chance after the check.
          queueMicrotask(() => (visible = false));
        },
      },
    );
    const reader = response.body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(10);
    await expect(reader.read()).rejects.toThrow("hidden");
    expect(sent).toEqual([true]);
    expect(refreshes).toBe(2);
  });

  it("ends the stream when the refresh fails, before any chunk", async () => {
    const response = guardedByteResponse(
      new Uint8Array(10),
      {},
      {
        register: () => () => undefined,
        release: () => undefined,
        terminatedMessage: "ended",
        refresh: async () => {
          throw new Error("fenced");
        },
      },
    );
    await expect(response.body!.getReader().read()).rejects.toThrow("fenced");
  });

  it("streams multi-chunk guarded responses without buffered compression so revocation stops mid-transfer", async () => {
    const payload = Buffer.alloc(256 * 1024, 0x61);
    let emitted = -1;
    let pulls = 0;
    let terminateStream: (() => void) | null = null;
    let releaseSecondPull!: () => void;
    const secondPullGate = new Promise<void>((resolve) => {
      releaseSecondPull = resolve;
    });
    const server = serveFetchHandler({
      compress: () => true,
      maxBodyBytes: () => 64 * 1024,
      oversized: () => new Response(null, { status: 413 }),
      failure: () => new Response(null, { status: 500 }),
      handler: async (request) =>
        guardedByteResponse(
          payload,
          {
            "content-type": "application/octet-stream",
            "content-length": String(payload.byteLength),
          },
          {
            register: (terminate) => {
              terminateStream = terminate;
              return () => undefined;
            },
            release: (n) => {
              emitted = n;
            },
            terminatedMessage: "revoked mid-transfer",
            refresh: async () => {
              pulls += 1;
              if (pulls === 2) await secondPullGate;
            },
            signal: request.signal,
          },
        ),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const outcome = await new Promise<{
        status: number;
        headers: Record<string, string | string[] | undefined>;
        receivedBytes: number;
        aborted: boolean;
      }>((resolve, reject) => {
        const timer = setTimeout(() => {
          releaseSecondPull();
          reject(new Error("timed out waiting for first chunk (response was eagerly buffered)"));
        }, 1_500);
        const req = httpRequest(
          `http://127.0.0.1:${port}/blob`,
          { headers: { "accept-encoding": "zstd, br, gzip" } },
          (res) => {
            let receivedBytes = 0;
            let revoked = false;
            res.on("data", (chunk: Buffer) => {
              receivedBytes += chunk.byteLength;
              if (!revoked) {
                revoked = true;
                res.pause();
                // Client received first chunk; revoke access before chunk 2 is allowed through.
                terminateStream?.();
                releaseSecondPull();
                res.resume();
              }
            });
            res.on("end", () => {
              clearTimeout(timer);
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                receivedBytes,
                aborted: false,
              });
            });
            res.on("aborted", () => {
              clearTimeout(timer);
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                receivedBytes,
                aborted: true,
              });
            });
            res.on("error", () => {
              clearTimeout(timer);
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                receivedBytes,
                aborted: true,
              });
            });
          },
        );
        req.on("error", () => undefined);
        req.end();
      });

      expect(outcome.status).toBe(200);
      expect(outcome.headers["content-encoding"]).toBeUndefined();
      expect(outcome.headers["x-dohc-no-buffer-compress"]).toBeUndefined();
      expect(outcome.aborted).toBe(true);
      expect(emitted).toBe(64 * 1024);
      expect(outcome.receivedBytes).toBeLessThanOrEqual(64 * 1024);
    } finally {
      releaseSecondPull();
      await new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      });
    }
  });
});
