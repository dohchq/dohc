import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRelay } from "../scripts/build.mjs";

// Two different clients over a real relay child process (the SYNC_RELAY_TEST_AUTH
// bearer seam), proving the ephemeral awareness transport end to end: client A
// sees client B come online + type, and B leaving clears B for A — all with no
// durable log write.

// The teardown can need the full 5s SIGTERM grace per child and up to 5.5s of
// linear rm() backoff (100+200+…+1000) once SQLite handles are still busy — over
// vitest's stock 10s hook budget before filesystem overhead. Leaving it at the
// default would fail teardown with a generic hook timeout in exactly the
// contention the retries exist for: a deadline outside its container again.
vi.setConfig({ hookTimeout: 30_000 });

let roots: string[] = [];
let children: ChildProcess[] = [];
let buildDirectory: string;

beforeAll(async () => {
  const output = join(packageRoot(), ".output");
  await mkdir(output, { recursive: true });
  buildDirectory = await mkdtemp(join(output, "presence-process-"));
  await buildRelay(buildDirectory);
}, 30_000);

afterAll(async () => {
  if (buildDirectory) await rm(buildDirectory, { recursive: true, force: true });
});

beforeEach(() => {
  roots = [];
  children = [];
});

afterEach(async () => {
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
          child.once("close", () => {
            clearTimeout(force);
            resolve();
          });
          child.kill("SIGTERM");
        }),
    ),
  );
  // The relay child owning relay.sqlite was just killed and Windows releases its
  // handles asynchronously — the same EBUSY shape fixed in windowsSpawn.test.ts,
  // one directory over. `force` swallows only ENOENT.
  await Promise.all(
    roots.map((root) =>
      rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    ),
  );
});

function packageRoot(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

async function spawnRelay(dbPath: string): Promise<string> {
  const child = spawn(process.execPath, [join(buildDirectory, "main.js")], {
    cwd: packageRoot(),
    env: {
      ...process.env,
      DOHC_RELAY_DEPLOYMENT_CONFIG: undefined,
      DOHC_RELAY_SERVICE_HOST_CONFIG: undefined,
      DOHC_RELAY_DEVICE_DELIVERY_CONFIG: undefined,
      NODE_ENV: "test",
      SYNC_RELAY_TEST_AUTH: "1",
      SYNC_RELAY_PORT: "0",
      SYNC_RELAY_DB_PATH: dbPath,
      FORCE_COLOR: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  return await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(
      () => reject(new Error(`relay did not report a port\n${stdout}\n${stderr}`)),
      // Keep the startup budget for a loaded host after compiling once per file.
      45_000,
    );
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      const match = /SYNC_RELAY_LISTENING host=([^\s]+) port=(\d+)/u.exec(stdout);
      if (match) {
        clearTimeout(timeout);
        resolve(`http://${match[1]}:${match[2]}`);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("exit", (code) => {
      clearTimeout(timeout);
      if (code !== null && code !== 0) console.error(`Relay child exited with ${code}:\n${stderr}`);
      reject(new Error(`relay exited before listening: ${code}\n${stdout}\n${stderr}`));
    });
  });
}

async function tempDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dohc-presence-int-"));
  roots.push(root);
  return root;
}

function bearer(userId: string): Record<string, string> {
  return { authorization: `Bearer test:${userId}` };
}

async function claimWorkspace(baseUrl: string, userId: string, workspaceId: string): Promise<void> {
  const r = await fetch(`${baseUrl}/sync/workspaces`, {
    method: "POST",
    headers: { ...bearer(userId), "content-type": "application/json" },
    body: JSON.stringify({ workspaceId }),
  });
  expect(r.status).toBe(200);
}

interface Peer {
  faceToken: string;
  sessionToken: string;
  isSelf: boolean;
  displayName: string | null;
  state: unknown;
}

async function publish(
  baseUrl: string,
  userId: string,
  workspaceId: string,
  topic: string,
  body: Record<string, unknown>,
): Promise<Peer[]> {
  const r = await fetch(
    `${baseUrl}/sync/${workspaceId}/presence?topic=${encodeURIComponent(topic)}`,
    {
      method: "POST",
      headers: { ...bearer(userId), "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  expect(r.status).toBe(200);
  return ((await r.json()) as { peers: Peer[] }).peers;
}

async function poll(
  baseUrl: string,
  userId: string,
  workspaceId: string,
  topic: string,
  since: number,
  hold: number,
): Promise<{ version: number; peers: Peer[] }> {
  const r = await fetch(
    `${baseUrl}/sync/${workspaceId}/presence?topic=${encodeURIComponent(topic)}&since=${since}&hold=${hold}`,
    { method: "GET", headers: bearer(userId) },
  );
  expect(r.status).toBe(200);
  return (await r.json()) as { version: number; peers: Peer[] };
}

// Grant a chat share addressed to a recipient user id, returning the
// shareId. The selector's channelWireId is what the presence gate keys on.
async function createChatShare(
  baseUrl: string,
  granter: string,
  workspaceId: string,
  recipientUserId: string,
  channelWireId: string,
): Promise<string> {
  const r = await fetch(`${baseUrl}/sync/${workspaceId}/shares`, {
    method: "POST",
    headers: { ...bearer(granter), "content-type": "application/json" },
    body: JSON.stringify({ channelWireId, access: "read-write", recipientUserId }),
  });
  expect(r.status).toBe(200);
  return ((await r.json()) as { shareId: string }).shareId;
}

// Append the authoritative channel kind the share/presence gates resolve from
// the owner's log. A wire id alone is not enough to prove a channel is human.
async function appendChannelCreate(
  baseUrl: string,
  owner: string,
  workspaceId: string,
  originSeq: number,
  channelWireId: string,
): Promise<void> {
  const r = await fetch(`${baseUrl}/sync/${workspaceId}/log`, {
    method: "POST",
    headers: { ...bearer(owner), "content-type": "application/json" },
    body: JSON.stringify({
      originId: "owner-origin",
      ops: [
        {
          originSeq,
          opKind: "chat.channel.create",
          recordedAtMs: 1,
          payload: {
            channelId: `channel-${channelWireId}`,
            name: `name-${channelWireId}`,
            slug: `slug-${channelWireId}`,
            kind: "channel",
            createdAtMs: 1,
            wireId: channelWireId,
          },
        },
      ],
    }),
  });
  expect(r.status).toBe(200);
}

async function sharePresenceRaw(
  baseUrl: string,
  userId: string,
  shareId: string,
  topic: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
  const r = await fetch(
    `${baseUrl}/sync/shares/${shareId}/presence?topic=${encodeURIComponent(topic)}`,
    {
      method: "POST",
      headers: { ...bearer(userId), "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return { status: r.status, body: await r.text() };
}

async function sharePublish(
  baseUrl: string,
  userId: string,
  shareId: string,
  topic: string,
  body: Record<string, unknown>,
): Promise<Peer[]> {
  const r = await sharePresenceRaw(baseUrl, userId, shareId, topic, body);
  expect(r.status).toBe(200);
  return (JSON.parse(r.body) as { peers: Peer[] }).peers;
}

describe("two-client presence over a real relay child", () => {
  it("converges an OWNER (workspace scope) and a PARTICIPANT (share scope) on one shared-channel presence scope via the wireId topic", async () => {
    const relayRoot = await tempDir();
    const baseUrl = await spawnRelay(join(relayRoot, "relay.sqlite"));

    // The shared channel lives in the OWNER's workspace; its cross-machine wire
    // id IS the presence topic both sides key on (the relay's chat-share gate
    // admits exactly the granted channelWireId as the topic).
    const ownerWs = "workspace-shared";
    const wireId = "wire-general";
    await claimWorkspace(baseUrl, "owner", ownerWs);
    await appendChannelCreate(baseUrl, "owner", ownerWs, 0, wireId);
    const shareId = await createChatShare(baseUrl, "owner", ownerWs, "member", wireId);

    // OWNER publishes presence via the WORKSPACE route on the wireId topic.
    // Send displayName on both peers to prove the relay strips caller-supplied names.
    const ownerView = await publish(baseUrl, "owner", ownerWs, wireId, {
      clientId: "owner-1",
      state: { displayName: "Owner", typing: false },
    });
    expect(ownerView).toHaveLength(1);
    expect(ownerView[0]?.isSelf).toBe(true);

    const memberView = await sharePublish(baseUrl, "member", shareId, wireId, {
      clientId: "member-1",
      state: { displayName: "Member", typing: true },
    });
    expect(memberView).toHaveLength(2);
    expect(memberView.filter((p) => p.isSelf)).toHaveLength(1);
    const memberPoll = await fetch(
      `${baseUrl}/sync/shares/${shareId}/presence?topic=${encodeURIComponent(wireId)}&clientId=member-1&hold=0`,
      { headers: bearer("member") },
    );
    expect(memberPoll.status).toBe(200);
    const memberPolled = ((await memberPoll.json()) as { peers: Peer[] }).peers;
    expect(memberPolled.map((p) => p.sessionToken)).toEqual(memberView.map((p) => p.sessionToken));
    for (const peers of [memberView, memberPolled]) {
      expect(peers.find((p) => !p.isSelf)?.displayName).toBe("owner");
      expect(peers.find((p) => p.isSelf)?.displayName).toBe("member");
      for (const peer of peers) {
        expect(peer).not.toHaveProperty("userId");
        expect(peer).not.toHaveProperty("clientId");
        expect(peer.state).not.toHaveProperty("displayName");
      }
    }

    const ownerRead = await poll(baseUrl, "owner", ownerWs, wireId, 0, 0);
    const member = ownerRead.peers.find((p) => (p.state as { typing?: boolean }).typing === true);
    expect(member?.displayName).toBe("member");
    expect(member?.state).toMatchObject({ typing: true });

    const absent = await sharePresenceRaw(baseUrl, "stranger", "never-existed", wireId, {
      clientId: "x",
    });
    const denied = await sharePresenceRaw(baseUrl, "stranger", shareId, wireId, { clientId: "x" });
    expect(absent.status).toBe(404);
    expect([denied.status, denied.body]).toEqual([absent.status, absent.body]);
    const afterProbe = await poll(baseUrl, "owner", ownerWs, wireId, 0, 0);
    expect(afterProbe.peers).toHaveLength(2);
    expect(afterProbe.peers.every((p) => !Object.hasOwn(p, "userId"))).toBe(true);
  }, 90_000);

  it("a non-owner cannot read another workspace's presence (isolation)", async () => {
    const relayRoot = await tempDir();
    const baseUrl = await spawnRelay(join(relayRoot, "relay.sqlite"));
    await claimWorkspace(baseUrl, "owner", "private-ws");
    const r = await fetch(`${baseUrl}/sync/private-ws/presence?topic=general&since=0&hold=0`, {
      method: "GET",
      headers: bearer("intruder"),
    });
    expect(r.status).toBe(404);
  }, 90_000);
});
