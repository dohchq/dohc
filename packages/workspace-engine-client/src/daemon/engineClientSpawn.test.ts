import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { createEngineClient, encodeFrame, FrameDecoder } from "./engineClient";

const spawning = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn: spawning }));
afterEach(() => {
  spawning.mockReset();
  vi.unstubAllEnvs();
});

function child({ exitsWhenInputCloses = true } = {}) {
  const value = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn(),
  });
  const decoder = new FrameDecoder(1024 * 1024);
  value.stdin.on("data", (bytes) => {
    for (const frame of decoder.push(bytes))
      if (frame.kind === "control") {
        const envelope = JSON.parse(frame.payload.toString("utf8"));
        if (envelope.type === "hello")
          queueMicrotask(() =>
            value.stdout.write(
              encodeFrame(
                1,
                0,
                Buffer.from(
                  JSON.stringify({
                    type: "helloAck",
                    protocolVersion: 2,
                    sessionGeneration: 1,
                    capabilities: ["core", "blobs"],
                    limits: {
                      maxFrameBytes: 1024 * 1024,
                      maxBlobChunkBytes: 64 * 1024,
                      maxStringBytes: 64 * 1024,
                      maxCollectionLen: 1024,
                      maxBatchLen: 64,
                      maxJsonDepth: 32,
                    },
                  }),
                ),
                1024 * 1024,
              ),
            ),
          );
      }
  });
  const exit = (code: number | null, signal: NodeJS.Signals | null) => {
    value.exitCode = code;
    value.signalCode = signal;
    value.stdout.end();
    value.stderr.end();
    value.emit("exit", code, signal);
    value.emit("close", code, signal);
  };
  value.kill.mockImplementation((signal: NodeJS.Signals = "SIGTERM") => {
    if (signal === "SIGKILL") exit(null, signal);
  });
  if (exitsWhenInputCloses) value.stdin.on("finish", () => exit(0, null));
  return value;
}

it("never passes on a live host configuration from this process's environment", async () => {
  vi.stubEnv("DOHC_ENGINE_LIVE_HOST_CONFIG", "foreign-session.json");
  vi.stubEnv("DOHC_ENGINE_OWNER_HOST_CONFIG", "foreign-owner.json");
  spawning.mockImplementation(child);
  const client = await createEngineClient({
    command: "owned-engine",
    authToken: "owned-token",
    protocolVersion: 2,
    capabilities: ["core", "blobs"],
    env: {},
    privateLiveApplication: { aggregateBytes: 200_000_000, maxUploads: 1 },
  });
  try {
    expect(spawning.mock.calls[0]![2].env.DOHC_ENGINE_LIVE_HOST_CONFIG).toBeUndefined();
    expect(spawning.mock.calls[0]![2].env.DOHC_ENGINE_OWNER_HOST_CONFIG).toBeUndefined();
  } finally {
    client.close();
    await client.waitForExit();
  }
});

it("kills an engine that is still running 2 seconds after its input closes", async () => {
  const engine = child({ exitsWhenInputCloses: false });
  spawning.mockReturnValue(engine);
  const client = await createEngineClient({
    command: "owned-engine",
    authToken: "owned-token",
    protocolVersion: 2,
    capabilities: ["core", "blobs"],
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    client.close();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(engine.kill.mock.calls).toEqual([["SIGKILL"]]);
    await client.waitForExit();
  } finally {
    vi.useRealTimers();
  }
});
