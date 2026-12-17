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

it("keeps a port another listener still holds when one server on it closes", async () => {
  const server = trackInternalLoopbackServer(createServer());
  const port = await listen(server);
  const release = registerInternalLoopbackPort(port);
  await close(server);
  expect(isInternalLoopbackPort(port)).toBe(true);
  release();
  expect(isInternalLoopbackPort(port)).toBe(false);
});
