// Prepares two unpacked copies of the packaged app for the release sync check.
// Usage: node --import tsx tools/release-sync/prepare.mts <folder> <host> <resources folder>...
//
// The packaged engine must first refuse the check's server. Then each copy gets an engine that differs
// from the packaged one by one public root's key. Neither engine, the key nor the CA leaves this machine.
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  VersionedLiveAdapter,
  WorkspaceDaemonRequester,
} from "../../packages/workspace-engine-client/src/index.ts";
import { createEngineClient } from "../../packages/workspace-engine-client/src/daemon/index.ts";
import { mintTestCa, trustInEngineCopy } from "./test-ca.mjs";

const [folder, host, ...resources] = process.argv.slice(2);
if (!folder || !host || !resources.length)
  throw new Error("Give a folder, a host name and each app copy's resources folder.");
const NAME = process.platform === "win32" ? "dohc-workspace-engine.exe" : "dohc-workspace-engine";
const { ca, certificate, key } = await mintTestCa(host);
for (const [name, text] of [
  ["ca.pem", ca],
  ["server.pem", certificate],
  ["server.key", key],
] as const)
  writeFileSync(join(folder, name), text, { mode: 0o600, flag: "wx" });

let requests = 0;
let handshakesRefused = 0;
const server = createServer({ cert: certificate, key }, (_request, response) => {
  requests += 1;
  response.writeHead(401, { "content-type": "application/json" }).end("{}");
});
server.on("tlsClientError", () => (handshakesRefused += 1));
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `https://${host}:${(server.address() as AddressInfo).port}`;
const workspaces = mkdtempSync(join(folder, "prepare-"));

async function claim(command: string) {
  const before = { requests, handshakesRefused };
  const client = await createEngineClient({
    command,
    authToken: "release-sync",
    protocolVersion: 2,
    capabilities: [],
    onStderr: () => undefined,
  });
  try {
    const workspaceId = "release-sync-prepare";
    const adapter = await VersionedLiveAdapter.openWorkspace(client, {
      rootDir: mkdtempSync(join(workspaces, "home-")),
      workspaceId,
      relay: { baseUrl, bearerToken: "fictional" },
    } as never);
    const error = await new WorkspaceDaemonRequester(client)
      .request("sync.claim", { workspaceId, accountId: null }, { workspace: adapter.workspace })
      .then(
        () => "none",
        (cause: Error & { wireCode?: string }) => cause.wireCode ?? cause.message,
      );
    return {
      error,
      requests: requests - before.requests,
      handshakesRefused: handshakesRefused - before.handshakesRefused,
    };
  } finally {
    client.close();
    await client.waitForExit();
  }
}

try {
  for (const path of resources) {
    const packaged = join(path, "workspace-engine", NAME);
    // It must get as far as the server's certificate and stop there, or this shows nothing about trust.
    const refused = await claim(packaged);
    console.log(`Packaged engine: ${JSON.stringify(refused)}`);
    if (refused.requests !== 0 || refused.handshakesRefused === 0)
      throw new Error("The packaged engine did not refuse the check's certificate.");
    const copy = `${packaged}.copy`;
    console.log(`Engine copy: ${JSON.stringify(trustInEngineCopy(packaged, copy, ca))}`);
    rmSync(packaged);
    renameSync(copy, packaged);
    // Apple silicon runs no program whose signature does not match its bytes.
    if (process.platform === "darwin")
      execFileSync("codesign", ["--force", "--sign", "-", packaged], { stdio: "pipe" });
    const trusted = await claim(packaged);
    console.log(`Engine copy at the same server: ${JSON.stringify(trusted)}`);
    if (trusted.requests === 0 || trusted.error !== "AUTH_FAILED")
      throw new Error("The engine copy did not reach the check's server.");
  }
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(workspaces, { recursive: true, force: true, maxRetries: 10 });
}
