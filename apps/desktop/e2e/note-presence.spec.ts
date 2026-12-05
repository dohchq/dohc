import { expect, test } from "@playwright/test";
import { join } from "node:path";
import * as Y from "yjs";
import { Awareness, encodeAwarenessUpdate } from "y-protocols/awareness";
import { RELAY_API_VERSION_HEADER } from "@dohc/workspace-contracts/relay-values";
import { docPresenceTopic } from "../src/renderer/collab/docPresence";
import { launchDesktopApp } from "./helpers/desktopApp";
import { relayJson } from "./helpers/relayPeer";
import { relayAdoptedIdentity, spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// Note presence over a real relay. The owner's desktop opens a note; a member
// with edit access publishes awareness on their workspace share, as their own
// desktop will once member presence is routed. The owner sees the member's face,
// without a caret, and it goes when the member leaves.

const WORKSPACE_ID = "e4-note-presence";
const OWNER = { token: "test:e4-presence-owner", user: "e4-presence-owner" };
const MEMBER = { token: "test:e4-presence-sam", email: "e4-presence-sam@dohc.test" };
const CLIENT = "e4-sam-desktop";
const BODY_END = { type: null, tname: "body", item: null, assoc: 0 };

const relayCall = (relay: SyncRelayHandle, token: string, path: string, body?: unknown) =>
  relayJson(relay.baseUrl, token, path, {
    headers: { [RELAY_API_VERSION_HEADER]: "2" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });

async function relayOk(relay: SyncRelayHandle, token: string, path: string, body?: unknown) {
  const answer = await relayCall(relay, token, path, body);
  expect(answer.status, answer.body).toBe(200);
  return JSON.parse(answer.body) as unknown;
}

async function objectIdOf(relay: SyncRelayHandle, path: string): Promise<string | undefined> {
  const identity = relayAdoptedIdentity(relay.dbPath, WORKSPACE_ID);
  if (!identity) return undefined;
  const query = new URLSearchParams({ since: "0", limit: "1000", ...identity });
  const log = await relayCall(relay, OWNER.token, `/sync/${WORKSPACE_ID}/log?${query}`);
  if (log.status !== 200) return undefined;
  const ops = (
    JSON.parse(log.body) as {
      ops: { opKind: string; payload: { objectId?: string; payloadAfterPath?: string } }[];
    }
  ).ops;
  return ops.find((op) => op.opKind === "moment.append" && op.payload.payloadAfterPath === path)
    ?.payload.objectId;
}

interface Peer {
  isSelf: boolean;
  displayName: string | null;
  state: { yc?: number; update?: string } | null;
}

function member(relay: SyncRelayHandle, shareId: string, objectId: string) {
  const awareness = new Awareness(new Y.Doc());
  const path = () =>
    `/sync/shares/${shareId}/presence?topic=${encodeURIComponent(
      docPresenceTopic({ workspaceId: WORKSPACE_ID, versionId: "main", objectId }),
    )}`;
  const publish = async (cursor: { anchor: unknown; head: unknown } | null) => {
    awareness.setLocalState({ cursor });
    return (await relayOk(relay, MEMBER.token, path(), {
      clientId: CLIENT,
      state: {
        yc: awareness.clientID,
        update: Buffer.from(encodeAwarenessUpdate(awareness, [awareness.clientID])).toString(
          "base64",
        ),
      },
    })) as { peers: Peer[] };
  };
  return {
    publish,
    async leave() {
      await relayOk(relay, MEMBER.token, path(), { clientId: CLIENT, leave: true });
      awareness.destroy();
    },
  };
}

test("@two-client a member is present on the owner's note", async () => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      { path: "plan.md", contents: "# Plan\n\nPack bags.\n\nBook the ferry.\n" },
    ]);
    await seedWorkspaceManifest(temp, WORKSPACE_ID);
    relay = await spawnSyncRelay({
      dbPath: join(temp.baseDir, "relay", "relay.sqlite"),
      env: { DOHC_RELAY_ENGINE_API_MIN: "2" },
    });
    await relayOk(relay, OWNER.token, "/sync/workspaces", { workspaceId: WORKSPACE_ID });
    await seedWorkspaceRegistry(temp, [
      {
        workspaceId: WORKSPACE_ID,
        rootPath: temp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER.user },
      },
    ]);
    await seedCloudCredentials(temp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      email: `${OWNER.user}@dohc.test`,
      userId: OWNER.user,
      token: OWNER.token,
    });
    desktop = await launchDesktopApp({
      workspace: temp,
      env: {
        DOHC_TEST_SYNC_DEBOUNCE_MS: "150",
        DOHC_TEST_SYNC_BACKOFF_MS: "250",
      },
    });
    const page = desktop.page;
    await openWorkspaceFromFirstRun(page, temp);

    await relayOk(relay, OWNER.token, `/sync/${WORKSPACE_ID}/members/invites`, {
      email: MEMBER.email,
      workspaceName: "Trip",
    });
    await relayOk(relay, OWNER.token, `/sync/${WORKSPACE_ID}/members/level`, { level: "edit" });
    const shares = (await relayOk(relay, MEMBER.token, "/sync/shares")) as {
      received: { shareId: string; selector: { kind?: string } }[];
    };
    const shareId = shares.received.find((row) => row.selector.kind === "workspace")!.shareId;
    let objectId: string | undefined;
    await expect
      .poll(async () => (objectId = await objectIdOf(relay!, "plan.md")), { timeout: 60_000 })
      .toEqual(expect.any(String));
    const sam = member(relay, shareId, objectId!);
    await expect(page.getByTestId("sync-status")).toHaveAttribute("data-state", "synced", {
      timeout: 60_000,
    });

    await explorerRow(page, "plan.md").click();
    const left = page.getByRole("region", { name: "Editor group 1" });
    const leftEditor = left.getByTestId("markdown-editor");
    await expect(leftEditor).toHaveAttribute("data-note-format", "2", { timeout: 30_000 });
    await sam.publish({ anchor: BODY_END, head: BODY_END });

    const face = left.getByRole("status", { name: /is here$/ });
    await expect(face).toBeVisible({ timeout: 30_000 });
    const caret = leftEditor.locator(".collaboration-carets__caret");
    await expect(caret).toHaveCount(0);
    await sam.leave();
    await expect(face).toHaveCount(0, { timeout: 30_000 });
  } finally {
    await relay?.stop();
    if (desktop) await cleanupDesktopWorkspace(desktop, temp);
    else await temp.cleanup();
  }
});
