import { createHash, randomUUID } from "node:crypto";

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect } from "vitest";
import { buildRelay } from "../../../../services/sync-relay/scripts/build.mjs";

import * as Y from "yjs";

import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";

import { openLiveDaemonWorkspace, type LiveDaemonWorkspace } from "../../e2e/helpers/daemonSeed";
import { spawnSyncRelay } from "../../e2e/helpers/syncRelay";
import { requireEngineBinaryOrSkip } from "../testing/engineBinary";

import type { EngineRelayWorkspaceClient } from "./engineRelayClient";
import type { DesktopLinkedChatStore } from "./liveLinkedChatStore";
import { probeRelayWorkspace } from "./relayWorkspaceProbe";
import {
  createWorkspaceEngineCapture,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";
import { waitForCapturedContents } from "./waitForPathMoments";

import { createTestScratch } from "./testTemp";

import { installWorkspaceDataKey, loadSecretDataKey } from "./workspaceDataKey";
import { enrollWorkspaceKeyEnvelope } from "./workspaceKeyEnvelopeEnrollment";
import { bootstrapJoinedWorkspace } from "./workspaceJoinEnrollment";

export const engine = requireEngineBinaryOrSkip();

let relayBuildDirectory: string;
export let compiledRelayMain: string;

beforeAll(async () => {
  if (engine.missing) return;
  if (process.env.DOHC_TEST_RELAY_MAIN) {
    compiledRelayMain = process.env.DOHC_TEST_RELAY_MAIN;
    return;
  }
  const output = fileURLToPath(
    new URL("../../../../services/sync-relay/.output/", import.meta.url),
  );
  await mkdir(output, { recursive: true });
  relayBuildDirectory = await mkdtemp(join(output, "two-daemon-sync-"));
  await buildRelay(relayBuildDirectory);
  compiledRelayMain = join(relayBuildDirectory, "main.js");
}, 30_000);

afterAll(async () => {
  if (relayBuildDirectory) {
    await rm(relayBuildDirectory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  }
}, 30_000);

export interface LiveDaemonCapture {
  workspace: LiveDaemonWorkspace["workspace"];
  sessions: LiveDaemonWorkspace["sessions"];
  capture: WorkspaceEngineCapture;
  chats: DesktopLinkedChatStore;
  relay: EngineRelayWorkspaceClient;
  // Rescan the folder and wait until capture has taken in what it found.
  reconcileCapture(): Promise<void>;
  // What the desktop does first at quit.
  beginShutdown(): void;
  close(): Promise<void>;
}

function reconcileDaemonCapture({ sessions, workspace }: LiveDaemonWorkspace): Promise<void> {
  return sessions.run(workspace, async ({ client, workspace: handle }) => {
    const adapter = new VersionedLiveAdapter(client, handle, {
      workspaceId: workspace.workspaceId,
    });
    let capture = await adapter.reconcileCapture();
    for (let attempt = 0; !capture.settled && attempt < 20; attempt++) {
      capture = await adapter.flushCapture();
    }
    expect(capture.settled, "capture settles after a rescan").toBe(true);
  });
}

export function pullCaptured(relay: EngineRelayWorkspaceClient, capture: WorkspaceEngineCapture) {
  return relay.pull((apply) => capture.runRelaySync(apply));
}

export async function pushUntilDrained(relay: EngineRelayWorkspaceClient) {
  let result = await relay.push();
  let pushed = result.pushed;
  while (result.hasMore) {
    result = await relay.push();
    pushed += result.pushed;
  }
  return { ...result, pushed };
}

export const testDraftProof = "a".repeat(64);
const draftStamp = async () =>
  createHash("sha256").update(testDraftProof).digest("hex").slice(0, 32);

export async function openLiveDaemonCapture(input: {
  workspaceId: string;
  rootPath: string;
  relay: { baseUrl: string; token: string };
}): Promise<LiveDaemonCapture> {
  const workspace = await openLiveDaemonWorkspace(input, {
    maxRestarts: 0,
    allowInsecureLoopbackForTests: new URL(input.relay.baseUrl).protocol === "http:",
  });
  const capture = createWorkspaceEngineCapture({
    draftStamp,
    ...workspace.workspace,
    rustEngineSessions: workspace.sessions,
  });
  const relay = workspace.relay.bind({
    ...workspace.workspace,
    relay: input.relay,
  });
  return daemonCapture(workspace, capture, relay);
}

export async function openJoinedDaemonCapture(input: {
  workspaceId: string;
  rootPath: string;
  relay: { baseUrl: string; token: string };
  passphrase?: string;
  onProtectedFilesLocked?: (locked: boolean) => void;
}): Promise<LiveDaemonCapture> {
  const workspace = await openLiveDaemonWorkspace(input, {
    maxRestarts: 0,
    allowInsecureLoopbackForTests: new URL(input.relay.baseUrl).protocol === "http:",
  });
  const relay = workspace.relay.bind({
    ...workspace.workspace,
    relay: input.relay,
  });
  const probe = await probeRelayWorkspace({
    workspaceId: input.workspaceId,
    relay: input.relay,
  });
  try {
    await bootstrapJoinedWorkspace({
      workspaceId: input.workspaceId,
      identity: probe.identity,
      ...(input.passphrase === undefined ? {} : { passphrase: input.passphrase }),
      transport: relay,
      installDataKey: async (key) => await installWorkspaceDataKey(input.rootPath, key),
    });
  } catch (error) {
    await workspace.close().catch(() => undefined);
    throw error;
  }
  const capture = createWorkspaceEngineCapture({
    draftStamp,
    ...workspace.workspace,
    rustEngineSessions: workspace.sessions,
    ...(input.onProtectedFilesLocked
      ? { onProtectedFilesLocked: input.onProtectedFilesLocked }
      : {}),
  });
  return daemonCapture(workspace, capture, relay);
}

function daemonCapture(
  workspace: LiveDaemonWorkspace,
  capture: WorkspaceEngineCapture,
  relay: EngineRelayWorkspaceClient,
): LiveDaemonCapture {
  return {
    workspace: workspace.workspace,
    sessions: workspace.sessions,
    capture,
    chats: workspace.chats,
    relay,
    reconcileCapture: () => reconcileDaemonCapture(workspace),
    beginShutdown: () => {
      capture.beginShutdown();
      workspace.sessions.beginShutdown();
    },
    close: async () => {
      try {
        await capture.stop();
      } finally {
        await workspace.close();
      }
    },
  };
}

export async function writeAndCapture(
  daemon: LiveDaemonCapture,
  rootPath: string,
  path: string,
  contents: string | Buffer,
): Promise<void> {
  const before = (await daemon.capture.listMoments({ limit: 1_000 })).moments.filter(
    (moment) => moment.path === path,
  ).length;
  const absolute = join(rootPath, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, contents);
  daemon.capture.observeFileEvents([{ path, operation: "update" }]);
  await waitForCapturedContents(daemon.capture, path, contents, before + 1);
}

export async function pullAndExpect(
  daemon: LiveDaemonCapture,
  rootPath: string,
  path: string,
  contents: string | Buffer,
): Promise<void> {
  const pull = await daemon.relay.pull((apply) => daemon.capture.runRelaySync(apply));
  expect(pull.applied).toBeGreaterThan(0);
  expect(await readFile(join(rootPath, path))).toEqual(Buffer.from(contents));
}

export async function expectTwoDaemonFileSync(input: {
  workspaceId: string;
  path: string;
  contents: string | Buffer;
  passphrase?: string;
  restart?: { contents: string | Buffer };
  rejoin?: boolean;
}): Promise<void> {
  const token = `test:${input.workspaceId}`;
  // Both roots are opened through EngineWorkspaceSessions (via
  // openLiveDaemonWorkspace/openLiveDaemonCapture); the daemon binds each
  // root to its database on first open.
  const rootA = await createTestScratch("dohc-two-daemon-a-");
  const rootB = await createTestScratch("dohc-two-daemon-b-");
  const relayRoot = await createTestScratch("dohc-two-daemon-relay-");
  const relay = await spawnSyncRelay({
    dbPath: join(relayRoot, "relay", "relay.sqlite"),
    compiledMain: compiledRelayMain,
  });
  let daemonA: LiveDaemonCapture | null = null;
  let daemonB: LiveDaemonCapture | null = null;
  let daemonC: LiveDaemonCapture | null = null;
  try {
    daemonA = await openLiveDaemonCapture({
      workspaceId: input.workspaceId,
      rootPath: rootA,
      relay: { baseUrl: relay.baseUrl, token },
    });
    await daemonA.relay.claim();
    if (input.passphrase !== undefined) {
      const key = await loadSecretDataKey(rootA, { createIfMissing: true });
      await enrollWorkspaceKeyEnvelope({
        workspaceId: input.workspaceId,
        dataKey: key,
        passphrase: input.passphrase,
        transport: daemonA.relay,
        installDataKey: async () => {
          throw new Error("The source workspace must not reinstall its key.");
        },
      });
    }

    // A successful relay position makes later file moments relay-visible.
    // Chat creation always journals, so it can establish that position before
    // the first file initializes the versioned workspace.
    await daemonA.chats.ensureGeneralChannel({ workspaceId: input.workspaceId });
    const bootstrapPush = await pushUntilDrained(daemonA.relay);
    expect(bootstrapPush.pushed).toBeGreaterThan(0);

    await writeAndCapture(daemonA, rootA, input.path, input.contents);

    const push = await pushUntilDrained(daemonA.relay);
    expect(push.pushed).toBeGreaterThan(0);

    daemonB = await openJoinedDaemonCapture({
      workspaceId: input.workspaceId,
      rootPath: rootB,
      relay: { baseUrl: relay.baseUrl, token },
      ...(input.passphrase === undefined ? {} : { passphrase: input.passphrase }),
    });
    await pullAndExpect(daemonB, rootB, input.path, input.contents);

    const moments = await daemonB.capture.listMoments({ limit: 100 });
    expect(moments.moments.some((moment) => moment.path === input.path)).toBe(true);

    if (input.restart) {
      await daemonB.close();
      daemonB = null;
      await writeAndCapture(daemonA, rootA, input.path, input.restart.contents);
      expect((await pushUntilDrained(daemonA.relay)).pushed).toBeGreaterThan(0);
      daemonB = await openLiveDaemonCapture({
        workspaceId: input.workspaceId,
        rootPath: rootB,
        relay: { baseUrl: relay.baseUrl, token },
      });
      await pullAndExpect(daemonB, rootB, input.path, input.restart.contents);
    }

    if (input.rejoin) {
      const rootC = await createTestScratch("dohc-two-daemon-c-");
      daemonC = await openJoinedDaemonCapture({
        workspaceId: input.workspaceId,
        rootPath: rootC,
        relay: { baseUrl: relay.baseUrl, token },
        ...(input.passphrase === undefined ? {} : { passphrase: input.passphrase }),
      });
      await pullAndExpect(daemonC, rootC, input.path, input.restart?.contents ?? input.contents);
    }
  } finally {
    await Promise.allSettled([daemonC?.close(), daemonB?.close(), daemonA?.close()]);
    await relay.stop();
  }
}

export interface OpenEditor {
  session: Awaited<ReturnType<WorkspaceEngineCapture["openYDocSession"]>>;
  // What the renderer holds: the opening state plus every remote update.
  doc: Y.Doc;
}

export async function openEditor(
  daemon: Pick<LiveDaemonCapture, "capture">,
  path: string,
  onEditRefused?: (requestId: string, message: string) => void,
): Promise<OpenEditor> {
  const doc = new Y.Doc();
  const session = await daemon.capture.openYDocSession({
    path,
    contentKind: "plaintext",
    onEditRefused,
    onRemoteUpdate: (update) => Y.applyUpdate(doc, update),
  });
  Y.applyUpdate(doc, session.initialUpdate);
  return { session, doc };
}

export async function typeAtEnd(editor: OpenEditor, text: string): Promise<void> {
  const typed = editor.doc.getText("plainText");
  const before = Y.encodeStateVector(editor.doc);
  typed.insert(typed.length, text);
  editor.session.applyLocalUpdate(Y.encodeStateAsUpdate(editor.doc, before));
  await editor.session.settleNow();
}

/** One of two computers that sync a workspace. */
export interface Device {
  daemon: LiveDaemonCapture;
  root: string;
  reopen(whileClosed?: (root: string) => Promise<void>): Promise<void>;
}

/** Windows keeps private saves out of the ordinary list. Other desktops
 * still let the owner save the kept copy beside the original. */
export async function expectPullOriginal(device: Device, path: string, bytes: Buffer) {
  const { keptCopies } = await device.daemon.capture.listKeptCopies();
  if (process.platform === "win32") {
    expect(keptCopies).toEqual([]);
    expect(await privateOriginals(device)).toEqual([bytes]);
  } else {
    expect(keptCopies.map((row) => row.path)).toEqual([path]);
    const result = await device.daemon.capture.saveKeptCopy(keptCopies[0]!.id);
    if (result.status !== "saved") throw new Error(result.status);
    expect(await readFile(join(device.root, result.path))).toEqual(bytes);
  }
}

/** Test-only view of files inaccessible to the ordinary kept-copy APIs. */
export async function privateOriginals(device: Device) {
  const dir = join(device.root, ".dohc", "engine", "private-pull");
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return Promise.all(
    names
      .filter((name) => /^[a-f0-9]+[.][0-9]+$/.test(name))
      .map((name) => readFile(join(dir, name))),
  );
}

/**
 * Two computers that sync one workspace. `here` makes it and runs `seed`.
 * `there` joins after that, in a folder `prepare` filled, and has pulled
 * nothing when `work` starts.
 */
export async function twoDevices(options: {
  seed: (here: Device) => Promise<void>;
  prepare?: (thereRoot: string) => Promise<void>;
  work: (here: Device, there: Device) => Promise<void>;
  largeFiles?: boolean;
  /** Set to sync protected files too. */
  passphrase?: string;
}) {
  const { passphrase } = options;
  const workspaceId = `two-devices-${randomUUID()}`;
  const relayRoot = await createTestScratch("dohc-two-devices-relay-");
  const server = await spawnSyncRelay({
    dbPath: join(relayRoot, "relay", "relay.sqlite"),
    ...(options.largeFiles ? { env: { DOHC_RELAY_LARGE_FILES: "1" } } : {}),
    compiledMain: compiledRelayMain,
  });
  const relay = { baseUrl: server.baseUrl, token: `test:${workspaceId}` };
  const devices: Device[] = [];
  const device = async (
    first: typeof openLiveDaemonCapture,
    prepare?: (rootPath: string) => Promise<void>,
  ): Promise<Device> => {
    const root = await createTestScratch("dohc-two-devices-");
    await prepare?.(root);
    const opened: Device = {
      root,
      daemon: await first({ workspaceId, rootPath: root, relay }),
      async reopen(whileClosed) {
        await opened.daemon.close();
        await whileClosed?.(root);
        opened.daemon = await openLiveDaemonCapture({ workspaceId, rootPath: root, relay });
      },
    };
    devices.push(opened);
    return opened;
  };
  try {
    const here = await device(openLiveDaemonCapture);
    await here.daemon.relay.claim();
    if (passphrase !== undefined) {
      await enrollWorkspaceKeyEnvelope({
        workspaceId,
        dataKey: await loadSecretDataKey(here.root, { createIfMissing: true }),
        passphrase,
        transport: here.daemon.relay,
        installDataKey: () => Promise.reject(new Error("This device has the key.")),
      });
    }
    await here.daemon.chats.ensureGeneralChannel({ workspaceId });
    await options.seed(here);
    await pushUntilDrained(here.daemon.relay);
    const there = await device(
      (input) => openJoinedDaemonCapture({ ...input, passphrase }),
      options.prepare,
    );
    await options.work(here, there);
  } finally {
    await Promise.allSettled(devices.map((opened) => opened.daemon.close()));
    await server.stop();
  }
}

/** The paths this computer's History records as deleted, newest first. */
export async function deletedPaths({ daemon }: Device): Promise<string[]> {
  const { moments } = await daemon.capture.listMoments({ limit: 1_000 });
  return moments.filter((moment) => moment.operation === "delete").map((moment) => moment.path);
}
