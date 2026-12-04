import { expect, test, type Locator, type Page } from "@playwright/test";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import { docPresenceTopic } from "../src/renderer/collab/docPresence";
import { activityPin, settingsNavPin } from "../src/testPins";
import { launchDesktopApp } from "./helpers/desktopApp";
import { claimRelayWorkspace, relayJson } from "./helpers/relayPeer";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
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
// desktop will once member presence is routed. The owner sees the member's face
// and caret in one hue, in split panes, and both go when the member leaves.

const WORKSPACE_ID = "e4-note-presence";
const OWNER = { token: "test:e4-presence-owner", user: "e4-presence-owner" };
const MEMBER = { token: "test:e4-presence-sam", email: "e4-presence-sam@dohc.test" };
const CLIENT = "e4-sam-desktop";
const BODY_END = { type: null, tname: "body", item: null, assoc: 0 };
const BODY_START = { type: null, tname: "body", item: null, assoc: -1 };

async function relayOk(relay: SyncRelayHandle, token: string, path: string, body?: unknown) {
  const answer = await relayJson(
    relay.baseUrl,
    token,
    path,
    body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
  );
  expect(answer.status, answer.body).toBe(200);
  return JSON.parse(answer.body) as unknown;
}

function findObjectId(log: unknown, path: string): string | null {
  if (Array.isArray(log)) {
    for (const item of log) {
      const found = findObjectId(item, path);
      if (found) return found;
    }
    return null;
  }
  if (log === null || typeof log !== "object") return null;
  const record = log as Record<string, unknown>;
  if (record.payloadAfterPath === path && typeof record.objectId === "string")
    return record.objectId;
  for (const value of Object.values(record)) {
    const found = findObjectId(value, path);
    if (found) return found;
  }
  return null;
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
    async ownerCursor() {
      const snapshot = await publish(awareness.getLocalState()?.cursor ?? null);
      const owner = snapshot.peers.find((peer) => !peer.isSelf && peer.state?.update);
      if (!owner?.state?.update || owner.state.yc === undefined) return undefined;
      const scratch = new Awareness(new Y.Doc());
      applyAwarenessUpdate(scratch, Buffer.from(owner.state.update, "base64"), null);
      const cursor = (scratch.getStates().get(owner.state.yc) as { cursor?: unknown } | undefined)
        ?.cursor;
      scratch.destroy();
      return cursor ?? null;
    },
    async leave() {
      await relayOk(relay, MEMBER.token, path(), { clientId: CLIENT, leave: true });
      awareness.destroy();
    },
  };
}

async function setTheme(page: Page, theme: "light" | "dark") {
  await page.getByTestId(activityPin("settings")).click();
  await page.getByTestId(settingsNavPin("appearance")).click();
  await page
    .getByRole("radiogroup", { name: "Theme" })
    .getByRole("radio", { name: theme === "light" ? "Light" : "Dark" })
    .click();
  await page.getByRole("button", { name: "Close settings", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
}

const borderColor = (caret: Locator) =>
  caret.evaluate((node) => getComputedStyle(node).borderLeftColor);
const textColor = (face: Locator) => face.evaluate((node) => getComputedStyle(node).color);

test("@two-client a member's face and caret show on the owner's note in one hue", async () => {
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
      env: { DOHC_RELAY_ENGINE_API_MIN: "2", DOHC_RELAY_BODY_SEQUENCE_NOTES: "1" },
    });
    await claimRelayWorkspace({
      baseUrl: relay.baseUrl,
      token: OWNER.token,
      workspaceId: WORKSPACE_ID,
    });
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
        DOHC_ENGINE_NOTE_BODY_SEQUENCE: undefined,
        DOHC_ENGINE_NEW_NOTE_BODY_SEQUENCE: undefined,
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
    const objectIdOf = async (path: string) => {
      let objectId: string | null = null;
      await expect
        .poll(
          async () => {
            const log = await relayJson(
              relay!.baseUrl,
              MEMBER.token,
              `/sync/shares/${shareId}/log?since=0&limit=500`,
            );
            objectId = log.status === 200 ? findObjectId(JSON.parse(log.body), path) : null;
            return objectId !== null;
          },
          { timeout: 60_000 },
        )
        .toBe(true);
      return objectId!;
    };

    await explorerRow(page, "plan.md").click();
    const left = page.getByRole("region", { name: "Editor group 1" });
    const leftEditor = left.getByTestId("markdown-editor");
    await expect(leftEditor).toHaveAttribute("data-note-format", "1", { timeout: 30_000 });
    const sam = member(relay, shareId, await objectIdOf("plan.md"));
    await sam.publish({ anchor: BODY_END, head: BODY_END });

    const face = left.getByRole("status", { name: /is here$/ });
    await expect(face).toBeVisible({ timeout: 30_000 });
    const name = (await face.getAttribute("title"))!;
    const caret = leftEditor.locator(".collaboration-carets__caret");
    await expect(caret).toHaveCount(1);
    await expect(caret.locator(".collaboration-carets__label")).toHaveText(name);
    expect(await borderColor(caret)).toBe(await textColor(face.locator("> *").first()));

    await page.getByTestId("create-editor-group-right").click();
    const right = page.getByRole("region", { name: "Editor group 2" });
    const rightEditor = right.getByTestId("markdown-editor");
    await expect(rightEditor.locator(".collaboration-carets__caret")).toHaveCount(1);
    await expect(right.getByRole("status", { name: /is here$/ })).toBeVisible();

    await leftEditor.getByText("Pack bags.").click();
    await expect.poll(() => sam.ownerCursor(), { timeout: 15_000 }).not.toBeNull();
    await writeFile(
      join(temp.rootPath, "plan.md.tmp"),
      "# Plan\n\nPack bags.\n\nBook the ferry.\n\nBring snacks.\n",
    );
    await rename(join(temp.rootPath, "plan.md.tmp"), join(temp.rootPath, "plan.md"));
    await expect(leftEditor).toContainText("Bring snacks.", { timeout: 30_000 });
    await expect(rightEditor).toContainText("Bring snacks.");
    await expect.poll(() => sam.ownerCursor(), { timeout: 15_000 }).not.toBeNull();

    await sam.publish({ anchor: BODY_START, head: BODY_END });
    const tint = leftEditor.locator('span[style*="color-mix"]').first();
    await expect(tint).toBeVisible();
    expect(await tint.evaluate((node) => getComputedStyle(node).opacity)).toBe("1");
    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      await page.screenshot({ path: test.info().outputPath(`note-presence-range-${theme}.png`) });
    }
    await sam.publish({ anchor: BODY_END, head: BODY_END });
    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      await page.screenshot({ path: test.info().outputPath(`note-presence-caret-${theme}.png`) });
    }

    await right.getByRole("button", { name: "Close editor group" }).click();
    await expect(page.getByRole("region", { name: /^Editor group \d+$/ })).toHaveCount(1);
    await expect(leftEditor.locator(".collaboration-carets__caret")).toHaveCount(1);

    await sam.leave();
    await expect(left.getByRole("status", { name: /is here$/ })).toHaveCount(0, {
      timeout: 30_000,
    });
    await expect(leftEditor.locator(".collaboration-carets__caret")).toHaveCount(0);

    await page.keyboard.press("ControlOrMeta+n");
    await expect(page.getByLabel("Page title")).toBeFocused();
    await page.keyboard.type("Trip");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Pack bags.");
    const tripEditor = page.getByTestId("markdown-editor").first();
    await expect(tripEditor).toHaveAttribute("data-note-format", "2", { timeout: 30_000 });
    const kai = member(relay, shareId, await objectIdOf("Trip.md"));
    await kai.publish({ anchor: BODY_END, head: BODY_END });
    await expect(page.getByRole("status", { name: /is here$/ }).first()).toBeVisible({
      timeout: 30_000,
    });
    await expect(tripEditor.locator(".collaboration-carets__caret")).toHaveCount(0);
    await kai.leave();
  } finally {
    await relay?.stop();
    if (desktop) await cleanupDesktopWorkspace(desktop, temp);
    else await temp.cleanup();
  }
});
