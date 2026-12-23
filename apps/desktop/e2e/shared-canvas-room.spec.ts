import { expect, test, type Locator, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import { claimRelayWorkspace } from "./helpers/relayPeer";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  canvasWidget,
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
} from "./helpers/workspace";

type ApiWindow = { dohcDesktop: DohcDesktopBridge };
const OWNER = "e2e-room-owner";
const RECIPIENT = "e2e-room-recipient";
const WS = "shared-room-owner";

// Posts through the composer's visible send button, then waits for the posted
// row: text still in the composer would match a wait on the Room's text.
async function post(where: Locator, text: string) {
  await where.getByTestId("chats-lane-composer").fill(text);
  await where
    .getByRole("button", { name: /^Send (message|reply)$/ })
    .filter({ visible: true })
    .click();
  await expect(where.getByTestId("chats-lane-message").filter({ hasText: text })).toBeVisible({
    timeout: 30_000,
  });
}

const room = (on: Page) => canvasWidget(on, "Room");

// How far each Room row reaches over the next one, in screen pixels.
const rowOverlaps = (on: Page) =>
  room(on)
    .getByTestId("chats-lane-message")
    .evaluateAll((rows) => {
      const boxes = rows.map((row) => row.getBoundingClientRect()).sort((a, b) => a.top - b.top);
      return boxes.slice(1).flatMap((box, i) => {
        const overlap = Math.round(boxes[i]!.bottom - box.top);
        return overlap > 1 ? [overlap] : [];
      });
    });

// From the next post on, the post's two checks of the Room pass and the send's
// own check can't reach the relay. `passing` sets how many Room checks pass.
async function failRoomSend(app: LaunchedDesktopApp, canvasShareId: string, passing = 2) {
  await app.app.evaluate(
    (_electron, { canvasShareId, passing }) => {
      const real = globalThis.fetch;
      let roomChecks = 0;
      Object.assign(globalThis, {
        restoreRoomFetch: () => (globalThis.fetch = real),
        roomChecks: () => roomChecks,
      });
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const share = /^\/sync\/shares\/([^/]+)$/.exec(url.pathname)?.[1];
        if (share && share !== canvasShareId && ++roomChecks > passing)
          throw new TypeError("fetch failed");
        return await real(input, init);
      }) as typeof fetch;
    },
    { canvasShareId, passing },
  );
}

// From the next post on, the post's two checks of the Room pass and the send's
// own check waits until `restoreRoomSend`.
async function holdRoomSend(app: LaunchedDesktopApp, canvasShareId: string) {
  await app.app.evaluate((_electron, canvasShareId) => {
    const real = globalThis.fetch;
    let roomChecks = 0;
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    Object.assign(globalThis, {
      restoreRoomFetch: () => {
        globalThis.fetch = real;
        release();
      },
      roomChecks: () => roomChecks,
    });
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const share = /^\/sync\/shares\/([^/]+)$/.exec(url.pathname)?.[1];
      if (share && share !== canvasShareId && ++roomChecks > 2) await held;
      return await real(input, init);
    }) as typeof fetch;
  }, canvasShareId);
}

async function roomChecks(app: LaunchedDesktopApp): Promise<number> {
  return await app.app.evaluate(() =>
    (globalThis as unknown as { roomChecks(): number }).roomChecks(),
  );
}

async function restoreRoomSend(app: LaunchedDesktopApp) {
  await app.app.evaluate(() =>
    (globalThis as unknown as { restoreRoomFetch(): void }).restoreRoomFetch(),
  );
}

// The received view's workspace, as the renderer's bridge names it.
async function viewWorkspaceId(page: Page): Promise<string> {
  return await page.evaluate(async () => {
    const api = (window as unknown as ApiWindow).dohcDesktop;
    const registry = await api.getWorkspaceRegistry();
    return registry.workspaces.find((entry) => entry.shareView)!.workspaceId;
  });
}

type Desktops = {
  desk: Page;
  relayUrl: string;
  ownerRoom: Locator;
  shareTab: Locator;
  shared: { shareId: string; grantId: string };
  recipient: LaunchedDesktopApp;
  recipientTemp: Awaited<ReturnType<typeof createTempWorkspace>>;
  // Opens the canvas's Share sheet and sets the recipient's level there.
  setLevel(access: "view" | "comment" | "edit", words: string): Promise<void>;
};

// Two desktops over one relay. The owner makes a canvas, says `kickoff` in its
// Room when given, and shares it at Comment. The recipient opens the share
// from an empty home.
async function withSharedCanvasRoom(kickoff: string | null, run: (d: Desktops) => Promise<void>) {
  const ownerTemp = await createTempWorkspace();
  const recipientTemp = await createTempWorkspace();
  let relay: SyncRelayHandle | null = null;
  let owner: LaunchedDesktopApp | null = null;
  const desktops: Partial<Desktops> = { recipientTemp };
  try {
    relay = await spawnSyncRelay({
      dbPath: join(ownerTemp.baseDir, "relay", "relay.sqlite"),
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "http://127.0.0.1:4199",
      },
    });
    await claimRelayWorkspace({ baseUrl: relay.baseUrl, token: `test:${OWNER}`, workspaceId: WS });
    await seedWorkspaceManifest(ownerTemp, WS);
    await seedWorkspaceRegistry(ownerTemp, [
      {
        workspaceId: WS,
        rootPath: ownerTemp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER },
      },
    ]);
    for (const [temp, user] of [
      [ownerTemp, OWNER],
      [recipientTemp, RECIPIENT],
    ] as const)
      await seedCloudCredentials(temp, {
        serverUrl: relay.baseUrl,
        relayUrl: relay.baseUrl,
        email: `${user}@dohc.test`,
        userId: user,
        token: `test:${user}`,
      });

    owner = await launchDesktopApp({ workspace: ownerTemp });
    const desk = owner.page;
    await openWorkspaceFromFirstRun(desk, ownerTemp);
    const title = await createCanvas(desk);
    const folder = `canvas-${await desk.locator("[data-current-canvas]").getAttribute("data-current-canvas")}`;
    const ownerRoom = desk.locator("[data-current-canvas] [data-canvas-room]");
    if (kickoff) await post(ownerRoom, kickoff);

    // A second canvas brings the tab strip, where the first one's Share sheet opens.
    await createCanvas(desk);
    const tabs = desk.getByRole("navigation", { name: "Open canvases" });
    const shareTab = tabs.getByRole("button", { name: title, exact: true });
    await shareTab.click({ button: "right" });
    await desk.getByRole("menuitem", { name: "Share canvas…" }).click();
    const sheet = desk.getByTestId("share-dialog");
    await sheet.getByTestId("share-email").fill(`${RECIPIENT}@dohc.test`);
    await sheet.getByTestId("share-access").click();
    await desk.getByTestId("share-access-comment").click();
    await sheet.getByTestId("share-create").click();
    await expect(sheet.getByTestId("share-invited")).toContainText(`${RECIPIENT}@dohc.test`, {
      timeout: 30_000,
    });
    const level = sheet.locator('[data-testid^="share-person-access-"]').first();
    await expect(level).toContainText("Can comment");
    const shared = await desk.evaluate(async (path) => {
      const api = (window as unknown as ApiWindow).dohcDesktop;
      const row = (await api.listRelayShares()).granted.find(
        (entry) =>
          entry.revokedAtMs === null &&
          JSON.stringify(entry.selector) === JSON.stringify({ paths: [path], versionId: null }),
      )!;
      const details = await api.getShareCopyDetails({
        shareId: row.shareId,
        grantId: row.grantId,
      });
      return {
        shareId: row.shareId,
        grantId: row.grantId,
        shareCode: details.status === "active" ? details.shareCode : "",
      };
    }, folder);
    await sheet.getByRole("button", { name: "Close" }).click();
    Object.assign(desktops, {
      desk,
      relayUrl: relay.baseUrl,
      ownerRoom,
      shareTab,
      shared,
      async setLevel(access: "view" | "comment" | "edit", words: string) {
        await shareTab.click({ button: "right" });
        await desk.getByRole("menuitem", { name: "Share canvas…" }).click();
        await level.click();
        await desk.getByTestId(`share-person-access-${shared.grantId}-${access}`).click();
        await expect(level).toContainText(words, { timeout: 30_000 });
        await sheet.getByRole("button", { name: "Close" }).click();
        await shareTab.click();
      },
    });

    desktops.recipient = await launchDesktopApp({ workspace: recipientTemp });
    const page = desktops.recipient.page;
    await page.getByTestId("first-run-open-share").click();
    await page.getByTestId("open-share-code").fill(shared.shareCode);
    await expect(page.getByTestId("open-share-start")).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId("open-share-start").click();
    await expect(page.getByTestId("shared-workspace-view")).toHaveAttribute("data-ready", "true", {
      timeout: 60_000,
    });
    await run(desktops as Desktops);
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(desktops.recipient ?? null, recipientTemp);
    await cleanupDesktopWorkspace(owner, ownerTemp);
  }
}

// The Room comes with the canvas: the recipient reads what was said before,
// posts, and reads the owner's reply. An agent on their computer is asked
// nothing from it. A post that wasn't sent, and a reaction after it, wait for
// Try again. At View the Room stays readable and takes no post.
test("@canvas-cutover-shares a received canvas's Room is read at View and posted to at Comment and Edit", async () => {
  test.setTimeout(300_000);
  await withSharedCanvasRoom("Kickoff: bring the float.", async (d) => {
    const { ownerRoom, shareTab, shared, recipientTemp } = d;
    let page = d.recipient.page;
    // From an empty home: the Room shows what was said before, and takes a post.
    await expect(room(page)).toContainText("Kickoff: bring the float.", { timeout: 60_000 });
    // The owner has no profile name, so their post was written as "You". Here it's theirs.
    const kickoffAuthor = room(page).getByTestId("chats-lane-message-author").first();
    await expect(kickoffAuthor).toBeVisible();
    await expect(kickoffAuthor).not.toHaveText(/^You$/);
    await post(room(page), "Two more boxes are coming.");
    // Once it's sent, it no longer says it's waiting.
    await expect(room(page).getByTestId("shared-room-post-waiting")).toHaveCount(0, {
      timeout: 30_000,
    });
    await shoot(page, "shared-room-comment-empty-home");

    // The owner sees the post in their own Room and replies.
    await shareTab.click();
    await expect(ownerRoom).toContainText("Two more boxes are coming.", { timeout: 60_000 });
    await post(ownerRoom, "Thanks, I'll make room.");
    await expect
      .poll(
        async () => {
          await page.getByRole("button", { name: "Refresh" }).click();
          return room(page).textContent();
        },
        { timeout: 60_000, intervals: [2_000] },
      )
      .toContain("Thanks, I'll make room.");

    // An agent on the recipient's computer gets nothing from the Room: neither
    // the owner's mention of it nor the recipient's own.
    await post(ownerRoom, "@agent count the chairs.");
    await expect
      .poll(
        async () => {
          await page.getByRole("button", { name: "Refresh" }).click();
          return room(page).textContent();
        },
        { timeout: 60_000, intervals: [2_000] },
      )
      .toContain("@agent count the chairs.");
    await post(room(page), "@agent check the till.");
    const config = await page.evaluate(
      async (workspaceId) => {
        const api = (window as unknown as ApiWindow).dohcDesktop;
        return await api.getMcpConfig({ workspaceId });
      },
      await viewWorkspaceId(page),
    );
    if ("unavailable" in config) throw new Error(config.message);
    await waitForCliEndpoint(config.home);
    const agentReads = async (...args: string[]) =>
      JSON.parse(
        (
          await runDohcCli({ homeDir: config.home, rootPath: config.workspacePath }, [
            "--json",
            "chat",
            ...args,
            "--as-agent",
          ])
        ).stdout,
      );
    expect(await agentReads("inbox")).toMatchObject({ threads: [], mentions: [] });
    // The view takes no watch at all.
    await expect(agentReads("watch", "--once", "--timeout", "1")).rejects.toThrow(
      "chats are not available in a read-only shared view",
    );
    // Its threads list as they are, with none unread for the agent.
    const groups = await page.evaluate(
      async (workspaceId) => {
        const api = (window as unknown as ApiWindow).dohcDesktop;
        const { channels } = await api.listChatChannels({ workspaceId, localOnly: true });
        return channels.flatMap((channel) => (channel.kind === "channel" ? [channel.name] : []));
      },
      await viewWorkspaceId(page),
    );
    expect(groups.length).toBeGreaterThan(0);
    for (const group of groups) {
      const { threads } = (await agentReads("threads", group)) as {
        threads: { unread: boolean }[];
      };
      expect(threads.length, group).toBeGreaterThan(0);
      expect(
        threads.filter((thread) => thread.unread),
        group,
      ).toEqual([]);
    }

    // At Edit, the received canvas reopens with its Room after a restart.
    await d.setLevel("edit", "Can edit");
    await d.recipient.close();
    d.recipient = await launchDesktopApp({ workspace: recipientTemp });
    page = d.recipient.page;
    await expect(page.getByTestId("shared-workspace-view")).toHaveAttribute("data-ready", "true", {
      timeout: 60_000,
    });
    await expect(room(page)).toContainText("Thanks, I'll make room.", { timeout: 60_000 });
    await expect(room(page).getByTestId("chats-lane-composer")).toBeVisible();
    // A post at Edit reaches the owner's Room too.
    await post(room(page), "The till is set up.");
    await expect(ownerRoom).toContainText("The till is set up.", { timeout: 60_000 });
    await expect(room(page).getByTestId("shared-room-post-waiting")).toHaveCount(0, {
      timeout: 30_000,
    });
    await shoot(page, "shared-room-edit-existing");

    // A post whose send can't check the Room waits for Try again. A Refresh never sends it.
    await failRoomSend(d.recipient, shared.shareId);
    await post(room(page), "The banner is up.");
    const notSent = room(page).getByTestId("shared-room-post-not-sent");
    await expect(notSent).toBeVisible({ timeout: 30_000 });
    await shoot(page, "shared-room-not-sent");
    await restoreRoomSend(d.recipient);
    const refresh = page.getByRole("button", { name: "Refresh" });
    await refresh.click();
    await expect(refresh).toBeEnabled({ timeout: 30_000 });
    await expect(room(page).getByTestId("chats-lane-composer")).toBeVisible();
    await expect(notSent).toBeVisible();

    // A reaction after the post that wasn't sent sends nothing: the post stays
    // not sent until Try again, and only then reaches the owner. The reaction's
    // two checks of the Room and its send's own check pass. The Try again
    // after it can't check the Room, so it fails once the reaction's send has
    // finished, since a view's sends run one at a time.
    await failRoomSend(d.recipient, shared.shareId, 3);
    const outcome = await page.evaluate(
      async (workspaceId) => {
        const api = (window as unknown as ApiWindow).dohcDesktop;
        const { channels } = await api.listChatChannels({ workspaceId, localOnly: true });
        let reacted = "no kickoff message found";
        let threadOfPost: string | null = null;
        for (const channel of channels) {
          const { threads } = await api.listChannelThreads({
            workspaceId,
            channelId: channel.id,
            lane: "chat",
          });
          for (const thread of threads) {
            const { messages } = await api.listChatMessages({ workspaceId, threadId: thread.id });
            if (messages.some((message) => JSON.stringify(message).includes("The banner is up.")))
              threadOfPost = thread.id;
            const kickoff = messages.find((message) => JSON.stringify(message).includes("Kickoff"));
            if (!kickoff) continue;
            const result = await api.setChatReaction({
              workspaceId,
              threadId: thread.id,
              messageId: kickoff.id,
              emoji: "👍",
              state: "added",
            });
            reacted = result.reaction.state;
          }
        }
        const tryAgain = await api.sendSharedRoomPosts({ workspaceId }).then(
          () => "sent",
          () => "failed",
        );
        // Where the post stands once both sends have finished, as this device
        // labels it.
        const { messages } = threadOfPost
          ? await api.listChatMessages({ workspaceId, threadId: threadOfPost })
          : { messages: [] };
        const banner = messages.find((message) =>
          JSON.stringify(message).includes("The banner is up."),
        );
        return { reacted, tryAgain, delivery: banner?.delivery ?? "sent" };
      },
      await viewWorkspaceId(page),
    );
    expect(outcome).toEqual({ reacted: "added", tryAgain: "failed", delivery: "not-sent" });
    // Every check ran: the reaction's two, its send's, and the Try again's.
    expect(await roomChecks(d.recipient)).toBe(4);
    await expect(notSent).toBeVisible();
    await expect(ownerRoom).not.toContainText("The banner is up.");

    // Try again sends it, once the Room can be checked.
    await restoreRoomSend(d.recipient);
    await notSent.getByRole("button", { name: "Try again" }).click();
    await expect(notSent).toHaveCount(0, { timeout: 30_000 });
    await expect(ownerRoom).toContainText("The banner is up.", { timeout: 60_000 });

    // A post whose send hasn't finished waits to send, with no Try again: the
    // send is still running. Zoomed out, no post covers another meanwhile.
    for (let i = 0; i < 3; i++) await page.locator(".cv-stage").press("-");
    await holdRoomSend(d.recipient, shared.shareId);
    await post(room(page), "Chairs are out.");
    const waiting = room(page).getByTestId("shared-room-post-waiting");
    await expect(waiting).toHaveText("Waiting to send", { timeout: 30_000 });
    await expect(room(page).getByRole("button", { name: "Try again" })).toHaveCount(0);
    await expect.poll(() => rowOverlaps(page)).toEqual([]);
    await shoot(page, "shared-room-waiting");
    await restoreRoomSend(d.recipient);
    await expect(waiting).toHaveCount(0, { timeout: 30_000 });
    await expect(ownerRoom).toContainText("Chairs are out.", { timeout: 60_000 });

    // At View the Room stays readable and takes no post.
    await d.setLevel("view", "Can view");
    await expect
      .poll(
        async () => {
          await page.getByRole("button", { name: "Refresh" }).click();
          return room(page).getByTestId("chats-lane-read-only").count();
        },
        { timeout: 60_000, intervals: [2_000] },
      )
      .toBe(1);
    await expect(room(page)).toContainText("Posting needs Comment or Edit on the canvas.");
    await expect(room(page)).toContainText("Two more boxes are coming.");
    await expect(room(page).getByTestId("chats-lane-composer")).toHaveCount(0);
    await shoot(page, "shared-room-view-existing");
  });
});

// The recipient's first post in an empty Room is sent once the Room is at
// View, so dohc sets it aside. Back at Comment, their next post reaches the
// owner, and the one set aside never does.
test("@canvas-cutover-shares a post after a first post set aside in an empty Room reaches the owner", async () => {
  test.setTimeout(300_000);
  await withSharedCanvasRoom(null, async (d) => {
    const { ownerRoom, shared } = d;
    const page = d.recipient.page;
    await expect(room(page).getByTestId("chats-lane-composer")).toBeVisible({ timeout: 60_000 });
    await failRoomSend(d.recipient, shared.shareId);
    await post(room(page), "First, from an empty Room.");
    await expect(room(page).getByTestId("shared-room-post-not-sent")).toBeVisible({
      timeout: 30_000,
    });
    await restoreRoomSend(d.recipient);

    await d.setLevel("view", "Can view");
    // Try again, before this window learns of View: the send checks the Room
    // and sets the post aside for good.
    await page.evaluate(async () => {
      const api = (window as unknown as ApiWindow).dohcDesktop;
      const registry = await api.getWorkspaceRegistry();
      const workspaceId = registry.workspaces.find((entry) => entry.shareView)!.workspaceId;
      await api.sendSharedRoomPosts({ workspaceId });
    });
    await expect(room(page).getByTestId("shared-room-post-withheld")).toBeVisible({
      timeout: 30_000,
    });
    await shoot(page, "shared-room-withheld");

    await d.setLevel("comment", "Can comment");
    await expect
      .poll(
        async () => {
          await page.getByRole("button", { name: "Refresh" }).click();
          return room(page).getByTestId("chats-lane-composer").count();
        },
        { timeout: 60_000, intervals: [2_000] },
      )
      .toBe(1);
    await post(room(page), "Second, after the one set aside.");
    await expect(ownerRoom).toContainText("Second, after the one set aside.", { timeout: 60_000 });
    await expect(room(page).getByTestId("shared-room-post-waiting")).toHaveCount(0, {
      timeout: 30_000,
    });
    await expect(room(page).getByTestId("shared-room-post-refused")).toHaveCount(0);
    await expect(ownerRoom).not.toContainText("First, from an empty Room.");
  });
});

// The recipient's phone and desktop are the same person in the same Room. The
// owner sees one author for both, a change of level reaches the phone, and
// ending the share ends the phone's reading and posting too.
test("@canvas-cutover-shares a received canvas's Room is one conversation on the recipient's phone and desktop", async () => {
  test.setTimeout(300_000);
  await withSharedCanvasRoom("Kickoff: bring the float.", async (d) => {
    const { desk, ownerRoom, shareTab, shared } = d;
    const page = d.recipient.page;
    const phone = async (post?: { id: string; body: string }, user = RECIPIENT) => {
      const response = await fetch(
        `${d.relayUrl}/sync/account/received-canvases/${shared.shareId}/room`,
        {
          method: post ? "POST" : "GET",
          headers: { authorization: `Bearer phone:${user}`, "content-type": "application/json" },
          ...(post ? { body: JSON.stringify(post) } : {}),
        },
      );
      const body = (await response.json()) as {
        canPost?: boolean;
        messageId?: string;
        messages?: { messageId: string; body: string | null; authorDisplayName: string }[];
      };
      return { status: response.status, ...body };
    };
    const bodies = async () => (await phone()).messages?.map((message) => message.body) ?? [];
    const refreshed = async () => {
      await page.getByRole("button", { name: "Refresh" }).click();
      return (await room(page).textContent()) ?? "";
    };

    // The phone reads what was said before and what the desktops say now.
    await expect(room(page)).toContainText("Kickoff: bring the float.", { timeout: 60_000 });
    await post(room(page), "From my desktop.");
    await shareTab.click();
    await expect(ownerRoom).toContainText("From my desktop.", { timeout: 60_000 });
    await expect
      .poll(bodies, { timeout: 60_000 })
      .toEqual(["From my desktop.", "Kickoff: bring the float."]);

    // A phone post reaches both desktops once, even when the phone sends it again.
    const draft = { id: "phone-post-1", body: "From my phone." };
    const sent = await phone(draft);
    expect(sent).toMatchObject({ status: 200, messageId: expect.any(String) });
    expect((await phone(draft)).messageId).toBe(sent.messageId);
    await expect(ownerRoom).toContainText(draft.body, { timeout: 60_000 });
    await expect.poll(refreshed, { timeout: 60_000, intervals: [2_000] }).toContain(draft.body);
    for (const where of [ownerRoom, room(page)])
      await expect(
        where.getByTestId("chats-lane-message").filter({ hasText: draft.body }),
      ).toHaveCount(1);

    // The owner sees the same person on both, and never as themselves.
    const rows = (await phone()).messages!;
    const author = (text: string) => rows.find((row) => row.body === text)?.authorDisplayName;
    expect(author(draft.body)).toBe(author("From my desktop."));
    expect(author(draft.body)).not.toBe(author("Kickoff: bring the float."));
    await expect(ownerRoom.getByTestId("chats-lane-message-author").first()).toBeVisible();
    const named = await ownerRoom.getByTestId("chats-lane-message-author").allTextContents();
    expect(named).toContain(author(draft.body));

    // The owner's reply reaches the phone. Someone else's phone reads nothing.
    await post(ownerRoom, "Thanks, I'll make room.");
    await expect.poll(bodies, { timeout: 60_000 }).toContain("Thanks, I'll make room.");
    expect((await phone(undefined, "e2e-room-stranger")).status).toBe(404);
    expect((await phone({ id: "stranger", body: "Hello?" }, "e2e-room-stranger")).status).toBe(404);

    // At View the phone reads and can't post. Back at Comment it posts again.
    await d.setLevel("view", "Can view");
    expect(await phone()).toMatchObject({ status: 200, canPost: false });
    expect((await phone({ id: "at-view", body: "Posted at View." })).status).toBe(404);
    await d.setLevel("comment", "Can comment");
    expect((await phone()).canPost).toBe(true);
    expect((await phone({ id: "back", body: "Back at Comment." })).status).toBe(200);
    await expect(ownerRoom).toContainText("Back at Comment.", { timeout: 60_000 });

    // Ending the share ends the phone's Room, including a retry of a post it already sent.
    await desk.evaluate(
      (shareId) => (window as unknown as ApiWindow).dohcDesktop.revokeRelayShare({ shareId }),
      shared.shareId,
    );
    await expect.poll(async () => (await phone()).status, { timeout: 60_000 }).toBe(404);
    expect((await phone(draft)).status).toBe(404);
    expect((await phone({ id: "after-end", body: "After the end." })).status).toBe(404);
    await expect(ownerRoom).toContainText("Back at Comment.");
    for (const text of ["Posted at View.", "After the end.", "Hello?"])
      await expect(ownerRoom).not.toContainText(text);
  });
});

async function shoot(page: Page, name: string) {
  const dir = process.env.UI_AUDIT_SHOT_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  const room = canvasWidget(page, "Room");
  for (const theme of ["light", "dark"]) {
    await page.evaluate(
      (value) => document.documentElement.setAttribute("data-theme", value),
      theme,
    );
    await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
    await room.screenshot({ path: join(dir, `${name}-panel-${theme}.png`) });
  }
  await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));
}
