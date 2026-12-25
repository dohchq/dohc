import { randomInt } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";

// Linux gives sockets that ask for any port one from 32768 up, macOS and Windows from 49152.
export const RESERVED_PORTS = { from: 25_000, to: 32_767 };

/**
 * A free loopback port for a test server that must know its address before it starts.
 * It lies below the range the system hands out, so no other socket can be given it
 * while the server is still starting.
 */
export async function reservePort() {
  let refusal;
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = randomInt(RESERVED_PORTS.from, RESERVED_PORTS.to + 1);
    const server = createServer();
    try {
      server.listen(port);
      await once(server, "listening");
    } catch (error) {
      refusal = error;
      continue;
    }
    server.close();
    await once(server, "close");
    return port;
  }
  throw new Error("No free port for a test server.", { cause: refusal });
}
