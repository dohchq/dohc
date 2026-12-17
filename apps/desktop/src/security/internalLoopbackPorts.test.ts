import { createServer, type AddressInfo, type Server } from "node:net";
import { expect, it } from "vitest";
import {
  isInternalLoopbackPort,
  registerInternalLoopbackPort,
  trackInternalLoopbackServer,
} from "./internalLoopbackPorts";

const listen = (server: Server, port = 0) =>
  new Promise<number>((resolve) =>
    server.listen(port, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );
const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

it("counts a port as dohc's until every registration of it is released, each once", () => {
  const port = 61_234;
  const first = registerInternalLoopbackPort(port);
  const second = registerInternalLoopbackPort(port);
  expect(isInternalLoopbackPort(port)).toBe(true);
  first();
  first();
  expect(isInternalLoopbackPort(port)).toBe(true);
  second();
  expect(isInternalLoopbackPort(port)).toBe(false);
  expect(isInternalLoopbackPort(port + 1)).toBe(false);
});

it("counts a server's port from when it listens until it closes, and again when it listens again", async () => {
  const server = trackInternalLoopbackServer(createServer());
  expect(server.listening).toBe(false);
  const port = await listen(server);
  expect(isInternalLoopbackPort(port)).toBe(true);
  await close(server);
  expect(isInternalLoopbackPort(port)).toBe(false);
  const again = await listen(server);
  expect(isInternalLoopbackPort(again)).toBe(true);
  await close(server);
  expect(isInternalLoopbackPort(again)).toBe(false);
});

it("keeps a port another listener still holds when one server on it closes", async () => {
  const server = trackInternalLoopbackServer(createServer());
  const port = await listen(server);
  const release = registerInternalLoopbackPort(port);
  await close(server);
  expect(isInternalLoopbackPort(port)).toBe(true);
  release();
  expect(isInternalLoopbackPort(port)).toBe(false);
});
