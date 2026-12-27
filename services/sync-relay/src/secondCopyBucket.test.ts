import { randomBytes } from "node:crypto";
import { ClientRequest, createServer, OutgoingMessage, type RequestListener } from "node:http";
import { connect, createServer as createLine, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkSecondCopyBucket } from "./secondCopyBucket";
import { fakeS3, pause, stopFakeS3, type Fault } from "./secondCopyBucket.test-helper";
import { ServerLogError } from "./serverLogWords";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  await stopFakeS3();
});

/** A line to the storage that all connections share. It stops for good after `stopsAfter` bytes. */
async function slowLine(to: URL, bytesPerMs: number, stopsAfter = Infinity) {
  let freeAt = 0,
    carried = 0;
  const carry = (from: Socket, into: Socket) => {
    let last: Promise<unknown> = Promise.resolve();
    from.on("data", (chunk: Buffer) => {
      from.pause();
      freeAt = Math.max(freeAt, performance.now()) + chunk.length / bytesPerMs;
      carried += chunk.length;
      if (carried > stopsAfter) return;
      last = pause(freeAt - performance.now()).then(() => {
        into.write(chunk);
        from.resume();
      });
    });
    from.on("error", () => {}).on("close", () => void last.then(() => into.end()));
  };
  const sockets: Socket[] = [];
  const line = createLine((near) => {
    const far = connect(Number(to.port), to.hostname);
    sockets.push(near, far);
    carry(near, far);
    carry(far, near);
  });
  await new Promise<void>((resolve) => line.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    line.close();
    for (const socket of sockets) socket.destroy();
  });
  return new URL(`http://127.0.0.1:${(line.address() as AddressInfo).port}`);
}

describe("second copy storage calls", () => {
  it("stores a name once, reads it back and tells a missing object apart", async () => {
    const s3 = await fakeS3(),
      bucket = s3.open();
    expect(await bucket.put("log/1", Buffer.from("first"))).toBe("created");
    expect(await bucket.put("log/1", Buffer.from("second"))).toBe("exists");
    expect((await bucket.get("log/1"))?.toString()).toBe("first");
    expect(await bucket.get("log/2")).toBeNull();
    // A wrong bucket name is not an empty place in the log.
    await expect(s3.open({}, "other").get("log/2")).rejects.toThrow(/404 NoSuchBucket/);
    await expect(bucket.put("log/../1", Buffer.from("x"))).rejects.toThrow(/Not a second copy/);
  });

  it("lists every page in order, from a given name", async () => {
    const bucket = (await fakeS3({ pageSize: 2 })).open();
    for (const name of ["log/3", "log/1", "log/5", "base/1", "log/2", "log/4"])
      await bucket.put(name, Buffer.from(name));
    expect(await bucket.list("log/")).toEqual(["log/1", "log/2", "log/3", "log/4", "log/5"]);
    expect(await bucket.list("log/", "log/3")).toEqual(["log/4", "log/5"]);
    expect(await bucket.list("none/")).toEqual([]);
  });

  const result = (more: boolean, ...names: string[]) =>
    `<ListBucketResult><IsTruncated>${more}</IsTruncated>${names.map((name) => `<Contents><Key>${name}</Key></Contents>`).join("")}</ListBucketResult>`;
  // Some storage leaves the count out, so the end of the document has to be enough.
  const uncounted = (body: string) => body.replace(/<KeyCount>.*<\/KeyCount>/, "");
  it.each<[string, (body: string) => string, RegExp]>([
    ["cut before it says whether more follows", (body) => body.slice(0, 40), /incomplete/],
    [
      "cut inside its last name",
      (body) => uncounted(body).slice(0, uncounted(body).indexOf("log/3") + 4),
      /incomplete/,
    ],
    [
      "cut between two names",
      (body) => uncounted(body).slice(0, uncounted(body).indexOf("<Contents><Key>log/3")),
      /incomplete/,
    ],
    ["missing a name it counted", (body) => body.replace("<Key>log/3</Key>", ""), /incomplete/],
    ["truncated but empty", () => result(true), /incomplete/],
    ["out of order", () => result(false, "log/3", "log/2"), /out of order/],
    [
      "starting at the name it should follow",
      () => result(false, "log/1", "log/2"),
      /out of order/,
    ],
    ["about other names", () => result(false, "zzz/1"), /out of order/],
  ])("refuses a listing that is %s", async (_, listing, problem) => {
    const behavior: Parameters<typeof fakeS3>[0] = {},
      bucket = (await fakeS3(behavior)).open();
    for (const name of ["log/1", "log/2", "log/3"]) await bucket.put(name, Buffer.from(name));
    expect(await bucket.list("log/", "log/1")).toEqual(["log/2", "log/3"]);
    behavior.listing = uncounted;
    expect(await bucket.list("log/", "log/1")).toEqual(["log/2", "log/3"]);
    behavior.listing = listing;
    await expect(bucket.list("log/", "log/1")).rejects.toThrow(problem);
  });

  it.each([500, 503, 520, 429, 409, "RequestTimeout", "drop", "silent"] as const)(
    "tries again after %s and reports the new object as created",
    async (fault) => {
      const s3 = await fakeS3({ fault: ({ count }) => (count <= 2 ? fault : undefined) });
      const bucket = s3.open({ silentForMs: 200 });
      expect(await bucket.put("log/1", Buffer.from("mine"))).toBe("created");
      expect(s3.requests).toHaveLength(3);
    },
  );

  it("never says created when the reply to the write that arrived was lost", async () => {
    const s3 = await fakeS3({ fault: ({ count }) => (count === 1 ? "lost" : undefined) }),
      bucket = s3.open();
    expect(await bucket.put("log/1", Buffer.from("mine"))).toBe("exists");
    expect((await bucket.get("log/1"))?.toString()).toBe("mine");
  });

  it("gives up in time with the last failure, and at once when trying again can't help", async () => {
    const down = await fakeS3({ fault: () => 503 }),
      started = performance.now();
    const failure = await down
      .open({ tryForMs: 500 })
      .get("log/1")
      .catch((error: Error) => error);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(failure).toMatchObject({
      message: expect.stringMatching(/in time/),
      cause: { message: expect.stringMatching(/503/) },
    });
    expect(down.requests.length).toBeGreaterThan(1);
    const silent = await fakeS3({ fault: () => "silent" }),
      asked = performance.now();
    await expect(silent.open({ tryForMs: 300, silentForMs: 200 }).get("log/1")).rejects.toThrow(
      /in time/,
    );
    expect(performance.now() - asked).toBeLessThan(5_000);
    const denied = await fakeS3({ fault: () => 403 });
    await expect(denied.open().put("log/1", Buffer.from("x"))).rejects.toThrow(/403/);
    expect(denied.requests).toHaveLength(1);
  });

  // Each of these takes far longer than a call may go on trying, and than the storage may stay silent.
  const patience = { tryForMs: 200, silentForMs: 200, slowestBytesPerMs: 500 };

  it("never cuts off a transfer that keeps moving, both ways", async () => {
    const s3 = await fakeS3(),
      bucket = s3.open(patience, "copy", await slowLine(s3.endpoint, 2_000)),
      large = randomBytes(4 * 1024 * 1024),
      started = performance.now();
    expect(await bucket.put("log/1", large)).toBe("created");
    expect(performance.now() - started).toBeGreaterThan(1_500);
    expect((await bucket.get("log/1"))?.equals(large)).toBe(true);
    expect(performance.now() - started).toBeGreaterThan(3_000);
    expect(s3.requests).toEqual(["PUT", "GET"]);
  });

  it("lets four objects share a slow line", async () => {
    const s3 = await fakeS3(),
      bucket = s3.open(patience, "copy", await slowLine(s3.endpoint, 2_000)),
      parts = Array.from({ length: 4 }, () => randomBytes(1024 * 1024));
    const stored = parts.map((part, at) => bucket.put(`full/${at}`, part));
    expect(await Promise.all(stored)).toEqual(parts.map(() => "created"));
    const read = await Promise.all(parts.map((_, at) => bucket.get(`full/${at}`)));
    expect(read.every((part, at) => part?.equals(parts[at]!))).toBe(true);
    expect(s3.requests).toHaveLength(8);
  });

  it.each(["put", "get"] as const)("ends a %s that stops halfway", async (call) => {
    const s3 = await fakeS3(),
      large = randomBytes(4 * 1024 * 1024),
      line = await slowLine(s3.endpoint, 20_000, 2 * 1024 * 1024),
      bucket = s3.open({ ...patience, slowestBytesPerMs: 4_000 }, "copy", line),
      started = performance.now();
    if (call === "get") s3.objects.set("log/1", large);
    await expect(
      call === "put" ? bucket.put("log/1", large) : bucket.get("log/1"),
    ).rejects.toMatchObject({ cause: { message: "The storage went silent." } });
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  /** A bucket behind a server that answers as `answer` says, whatever it has received. */
  const early = async (answer: RequestListener) => {
    const server = createServer(answer);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      server.close();
      server.closeAllConnections();
    });
    const line = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    return (await fakeS3()).open(patience, "copy", line);
  };
  const tooEarly = {
    cause: new ServerLogError("The storage answered before it had the whole object."),
  };

  it("sends no more of an object that was refused", async () => {
    let closed = false;
    const bucket = await early((request, response) => {
      request.on("error", () => {});
      request.socket.on("close", () => (closed = true));
      response.writeHead(403).end("<Error><Code>AccessDenied</Code></Error>");
    });
    await expect(bucket.put("log/1", randomBytes(16 * 1024 * 1024))).rejects.toThrow(
      /answered HTTP 403/,
    );
    await vi.waitFor(() => expect(closed).toBe(true), 2_000);
  });

  // A proxy might say yes before the storage has anything.
  it.each(["at once", "after it received the whole object"])(
    "doesn't believe a yes that began before the whole object was sent and ended %s",
    async (end) => {
      const bucket = await early((request, response) => {
        request.on("error", () => {});
        response.writeHead(200).flushHeaders();
        if (end === "at once") return void response.end();
        request.on("end", () => response.end()).resume();
      });
      await expect(bucket.put("log/1", randomBytes(16 * 1024 * 1024))).rejects.toMatchObject(
        tooEarly,
      );
    },
  );

  it("doesn't believe a yes while the last piece is still being written", async () => {
    const write = vi.spyOn(ClientRequest.prototype, "write");
    cleanups.push(async () => write.mockRestore());
    // The piece leaves, but this system never says so.
    write.mockImplementation(function (this: ClientRequest, piece: unknown) {
      return OutgoingMessage.prototype.write.call(this, piece, "utf8");
    });
    const bucket = await early((request, response) => {
      request.on("end", () => response.end()).resume();
    });
    await expect(bucket.put("log/1", Buffer.alloc(1))).rejects.toMatchObject(tooEarly);
  });

  it("stops at once when it is told to, during a request and between two", async () => {
    for (const fault of ["silent", 503] as const) {
      const s3 = await fakeS3({ fault: () => fault }),
        bucket = s3.open({ silentForMs: 60_000 }),
        stop = new AbortController(),
        started = performance.now();
      const calls = [
        bucket.put("log/1", Buffer.alloc(1), stop.signal),
        bucket.get("log/1", stop.signal),
      ];
      setTimeout(() => stop.abort(new Error("told to stop")), 150);
      for (const { reason } of (await Promise.allSettled(calls)) as PromiseRejectedResult[])
        expect(String(reason)).toMatch(/told to stop|aborted/);
      expect(performance.now() - started).toBeLessThan(5_000);
      const { length } = s3.requests;
      await pause(300);
      expect(s3.requests).toHaveLength(length);
    }
  });
});

describe("second copy bucket check", () => {
  it("passes storage that uses each name once, also when requests fail and replies are lost", async () => {
    await checkSecondCopyBucket((await fakeS3({ pageSize: 2 })).open());
    const faults: Fault[] = [undefined, "lost", undefined, 500, undefined, "drop", undefined];
    const shaky = await fakeS3({ fault: ({ count }) => faults[count % faults.length] });
    await checkSecondCopyBucket(shaky.open());
    expect(shaky.objects.size).toBe(4);
  });

  it.each([
    ["ignores the condition", { ignoresCondition: true }, /two writers/],
    ["looks first and stores later", { lateStoreMs: 20 }, /two writers/],
    ["replaces an object it refused to", { replacesOnRefusal: true }, /different bytes/],
    ["reads old data", { readsBehind: 1 }, /read right after/],
    ["remembers that an object was missing", { remembersMissing: true }, /read right after/],
    ["lists old data", { listsBehind: 1 }, /listing right after/],
    ["lists only its newest object", { listsOnlyNewest: true }, /left out/],
    ["forgets a taken name after a while", { afterRace: 200 }, /later write replace/],
    ["later replaces an object it refused to", { afterRace: 412 }, /refused write changed/],
  ] as const)("refuses storage that %s", async (_, behavior, problem) => {
    const bucket = (await fakeS3(behavior)).open();
    await expect(checkSecondCopyBucket(bucket)).rejects.toThrow(problem);
  });
});
