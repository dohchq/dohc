import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { test } from "node:test";
import { RESERVED_PORTS, reservePort } from "./reserve-port.mjs";

test("a reserved port is free, and the system never hands it to another socket", async () => {
  const server = createServer();
  const port = await reservePort();
  server.listen(port);
  await once(server, "listening");
  server.close();
  const lowestAutomaticPort =
    process.platform === "linux"
      ? Number(readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").split(/\s+/)[0])
      : 49_152;
  assert.ok(port >= RESERVED_PORTS.from && port <= RESERVED_PORTS.to);
  assert.ok(
    RESERVED_PORTS.to < lowestAutomaticPort,
    `ports from ${lowestAutomaticPort} are handed out automatically`,
  );
});
