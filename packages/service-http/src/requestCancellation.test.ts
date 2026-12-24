import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withConnectRetry } from "./connectRetry";
import { holdSource } from "./holdSource";

// These calls use the real fetch. Whether an unheld request is lost depends on when Node cleans up memory, so each
// test forces that while its call waits.
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

let server: Server;
let url: string;
let answer: (response: ServerResponse) => void;
let arrivals: string[];

beforeEach(async () => {
  arrivals = [];
  answer = () => {};
  server = createServer((incoming, response) => {
    incoming.setEncoding("utf8");
    let body = "";
    incoming.on("data", (chunk: string) => (body += chunk));
    incoming.on("end", () => {
      arrivals.push(body);
      answer(response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const send = withConnectRetry(fetch, { retryRequestBody: true });
const post = (signal: AbortSignal) => new Request(url, { method: "POST", body: "data", signal });

async function cleanUpMemory() {
  for (let round = 0; round < 5; round++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    collect();
  }
}

/** How the call ended, or "still waiting" two seconds after its cancellation. */
async function cancelled(
  call: (signal: AbortSignal) => Promise<unknown>,
  started = () => arrivals.length > 0,
) {
  const caller = new AbortController();
  const ended = call(caller.signal).then(
    () => "answered",
    (error: Error) => error.name,
  );
  await expect.poll(started, { timeout: 10_000 }).toBe(true);
  await cleanUpMemory();
  caller.abort();
  return Promise.race([
    ended,
    new Promise((resolve) => setTimeout(() => resolve("still waiting"), 2_000)),
  ]);
}

describe("cancelling a call to a server that has stopped answering", () => {
  it.each<[string, (signal: AbortSignal) => Promise<Response>]>([
    ["a request", (signal) => send(post(signal))],
    ["a request without a body", (signal) => send(new Request(url, { signal }))],
    [
      "a request rebuilt with other headers",
      (signal) => {
        const source = post(signal);
        return send(holdSource(new Request(source, { headers: { "x-added": "1" } }), source));
      },
    ],
    [
      "a request rebuilt from a copy",
      (signal) => {
        const source = post(signal);
        const init = { headers: { "x-added": "1" }, signal: source.signal };
        return send(holdSource(new Request(source.clone(), init), source));
      },
    ],
    [
      "a body sent only once",
      (signal) => withConnectRetry(fetch, { retryRequestBody: false })(post(signal)),
    ],
  ])("ends %s", async (_name, call) => {
    expect(await cancelled(call)).toBe("AbortError");
  });

  it("ends a read of an answer that began and then stalled", async () => {
    answer = (response) => {
      response.writeHead(200);
      response.write("start");
    };
    let began = false;
    const read = async (signal: AbortSignal) => {
      const body = (await send(post(signal))).body!;
      began = true;
      return new Response(body).text();
    };
    expect(await cancelled(read, () => began)).toBe("AbortError");
  });

  it("ends a call that connected on a later try, with its body intact", async () => {
    const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    let tries = 0;
    const flaky = withConnectRetry(
      (input, init) => {
        if (++tries < 3) throw new TypeError("fetch failed", { cause: refused });
        return fetch(input, init);
      },
      { retryRequestBody: true, intervalMs: 5 },
    );
    expect(await cancelled((signal) => flaky(post(signal)))).toBe("AbortError");
    expect(tries).toBe(3);
    expect(arrivals).toEqual(["data"]);
  });
});
