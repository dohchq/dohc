import { once } from "node:events";
import { connect } from "node:net";
import { afterEach, expect, it } from "vitest";
import { createEngineClient, type EngineClient } from "./engineClient";

// An engine in its own process, so its reply reaches the pipe while this thread is busy. It answers each request at
// once. After a "stall" request it stops reading its input. After a "hold" request it stops until something connects
// to the port its answer names.
const ENGINE = `
const net = require("net");
let buffered = Buffer.alloc(0), reading = true;
const send = envelope => {
  const payload = Buffer.from(JSON.stringify(envelope), "utf8"), frame = Buffer.alloc(12 + payload.length);
  frame.write("DOP1", 0, "ascii"); frame[4] = 1; frame[5] = 0; frame.writeUInt16LE(0, 6); frame.writeUInt32LE(payload.length, 8);
  payload.copy(frame, 12); process.stdout.write(frame);
};
const limits = {maxFrameBytes: 8388608, maxBlobChunkBytes: 65536, maxStringBytes: 1048576, maxCollectionLen: 1024, maxBatchLen: 64, maxJsonDepth: 32};
process.stdin.on("data", bytes => {
  if (!reading) return;
  buffered = Buffer.concat([buffered, bytes]);
  while (buffered.length >= 12 && buffered.length >= 12 + buffered.readUInt32LE(8)) {
    const length = buffered.readUInt32LE(8), envelope = JSON.parse(buffered.subarray(12, 12 + length).toString("utf8"));
    buffered = buffered.subarray(12 + length);
    if (envelope.type === "hello") send({type: "helloAck", protocolVersion: 2, sessionGeneration: 1, capabilities: ["core"], limits});
    else if (envelope.type === "request" && envelope.method === "stall") {reading = false; process.stdin.pause();}
    else if (envelope.type === "request" && envelope.method === "hold") {
      process.stdin.pause();
      const release = net.createServer(socket => {socket.destroy(); release.close(); process.stdin.resume();});
      release.listen(0, "127.0.0.1", () => send({type: "response", id: envelope.id, result: {port: release.address().port}}));
    }
    else if (envelope.type === "request" && envelope.method === "echo") send({type: "response", id: envelope.id, result: {deadlineMs: envelope.deadlineMs, params: envelope.params}});
    else if (envelope.type === "request") send({type: "response", id: envelope.id, result: {answered: true}});
  }
});`;

const clients: EngineClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.close();
    await client.waitForExit();
  }
});
async function engine() {
  const client = await createEngineClient({
    command: process.execPath,
    args: ["-e", ENGINE],
    authToken: "token",
    protocolVersion: 2,
    capabilities: ["core"],
    connectTimeoutMs: 10_000,
  });
  clients.push(client);
  return client;
}
const busy = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    /* busy */
  }
};
let id = 0;
const ask = (client: EngineClient, method = "answer", deadlineMs = 100) =>
  client.sendRequest({ id: ++id, method, params: {}, deadlineMs });

it("takes a reply the engine already sent when the thread was busy in a callback", async () => {
  for (const where of ["immediate", "timer", "reply"] as const) {
    const client = await engine();
    await ask(client);
    for (let trial = 0; trial < 5; trial++) {
      const { reply } = await new Promise<{ reply: Promise<unknown> }>((resolve) => {
        const run = () => {
          const pending = ask(client);
          pending.catch(() => {});
          busy(250);
          resolve({ reply: pending });
        };
        if (where === "immediate") setImmediate(run);
        else if (where === "timer") setTimeout(run, 0);
        else void ask(client).then(run);
      });
      await expect(reply).resolves.toMatchObject({ result: { answered: true } });
    }
  }
});

it("fails a request it could not write before its deadline as unsent", async () => {
  const client = await engine();
  const held = await ask(client, "hold", 10_000);
  const { port } = held.result as { port: number };
  // Larger than a pipe or socket buffer on every platform while the engine isn't reading, so the client holds the
  // next request until this write drains.
  const large = client.sendRequest({
    id: ++id,
    method: "answer",
    params: { filler: "x".repeat(4_000_000) },
    deadlineMs: 10_000,
  });
  large.catch(() => {});
  await expect(ask(client)).rejects.toMatchObject({
    name: "EngineRequestDeadlineError",
    unsent: true,
  });
  await once(connect(port, "127.0.0.1"), "close");
  await expect(large).resolves.toMatchObject({ result: { answered: true } });
  await expect(ask(client, "answer", 10_000)).resolves.toMatchObject({
    result: { answered: true },
  });
});

// Proves: a sent request the engine does not answer fails as sent, so the relay still stops that engine.
it("fails a sent request with no reply as sent", async () => {
  const client = await engine();
  await ask(client);
  await expect(ask(client, "stall")).rejects.toMatchObject({
    name: "EngineRequestDeadlineError",
    unsent: false,
  });
});

it("snapshots params before queueing and adjusts remaining deadlineMs without reparsing", async () => {
  const client = await engine();
  const held = await ask(client, "hold", 10_000);
  const { port } = held.result as { port: number };
  const large = client.sendRequest({
    id: ++id,
    method: "answer",
    params: { filler: "x".repeat(4_000_000) },
    deadlineMs: 10_000,
  });
  large.catch(() => {});
  const mutableParams = { tag: "before-mutation" };
  const queued = client.sendRequest({
    id: ++id,
    method: "echo",
    params: mutableParams,
    deadlineMs: 10_000,
  });
  mutableParams.tag = "mutated-after-send";
  await new Promise((resolve) => setTimeout(resolve, 25));
  await once(connect(port, "127.0.0.1"), "close");
  await expect(large).resolves.toMatchObject({ result: { answered: true } });
  const reply = await queued;
  const echoed = reply.result as { deadlineMs: number; params: { tag: string } };
  expect(echoed.params.tag).toBe("before-mutation");
  expect(echoed.deadlineMs).toBeGreaterThan(0);
  expect(echoed.deadlineMs).toBeLessThan(10_000);
});
