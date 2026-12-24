import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { mintTestCa, rootKey, trustInEngineCopy } from "./test-ca.mjs";

const HOST = "release-sync.test";
let folder;
let minted;
before(async () => {
  folder = mkdtempSync(join(tmpdir(), "dohc-release-sync-"));
  minted = await mintTestCa(HOST);
});
after(() => rmSync(folder, { recursive: true, force: true }));

/** Stands in for the engine: bytes that hold the public root's key `times` times. */
function engine(name, times) {
  const parts = [randomBytes(5000)];
  for (let index = 0; index < times; index += 1) parts.push(rootKey(), randomBytes(700));
  const path = join(folder, name);
  writeFileSync(path, Buffer.concat(parts));
  return path;
}

test("the engine copy differs from the shipped engine only in the one root's key", () => {
  const shipped = engine("shipped", 1);
  const original = readFileSync(shipped);
  const change = trustInEngineCopy(shipped, join(folder, "copy"), minted.ca);
  const copy = readFileSync(join(folder, "copy"));
  assert.deepEqual(readFileSync(shipped), original, "the shipped engine is only read");
  assert.equal(copy.length, original.length);
  assert.notDeepEqual(copy, original);
  rootKey().copy(copy, change.offset);
  assert.deepEqual(copy, original);
});

for (const [times, reason] of [
  [0, /does not hold/],
  [2, /more than once/],
])
  test(`an engine that holds the root's key ${times} times fails the check and leaves no copy`, () => {
    const copy = join(folder, `copy-${times}`);
    assert.throws(
      () => trustInEngineCopy(engine(`engine-${times}`, times), copy, minted.ca),
      reason,
    );
    assert.equal(existsSync(copy), false);
  });

test("the server certificate is accepted only by a client that trusts this run's CA", async () => {
  const server = createServer({ cert: minted.certificate, key: minted.key }, (_, response) =>
    response.end("ok"),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ask = (options) =>
    new Promise((resolve, reject) =>
      get(
        { host: "127.0.0.1", port: server.address().port, servername: HOST, ...options },
        (response) => response.resume().on("end", () => resolve(response.statusCode)),
      ).on("error", reject),
    );
  try {
    assert.equal(await ask({ ca: minted.ca, agent: false }), 200);
    await assert.rejects(ask({ agent: false }), /certificate/i);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
