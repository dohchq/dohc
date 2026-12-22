import { test, expect } from "@playwright/test";
import { openWorkspaceFixture } from "./workspaceFixture";

// Real viewer, share-web, relay handler and SQLite relay storage. Only account identity is a fixture, as in shared-channel.spec.ts.
// A workspace member who has no dohc app reads a page, comments on it and posts in a Group, while the owner's desktop reads the same log.
// The owner then opens the same workspace from their list of workspaces in another browser.
const workspaceId = "workspace-trip";

test("a member reads a page, comments on it and posts in a Group in the browser while the owner's desktop reads them", async ({
  browser,
}, testInfo) => {
  const fixture = await openWorkspaceFixture(browser, workspaceId);
  const { viewer, storage, failures, owner, append, write, group, message, signIn } = fixture;
  // A message in the planning Group's chat, which holds a reply and a reply to that reply.
  const talk = (id: string, body: string, parentMessageId?: string) => {
    const sent = message("wire-planning", id, body);
    return {
      ...sent,
      payload: {
        ...sent.payload,
        threadId: "thread-talk",
        ...(parentMessageId ? { parentMessageId } : {}),
      },
    };
  };

  await owner(`/sync/workspaces/${workspaceId}/name`, {
    method: "PUT",
    body: JSON.stringify({ name: "Lisbon trip" }),
  });
  await append([
    ...group("wire-planning", "planning"),
    message("wire-planning", "seed-1", "Hotel is booked."),
    {
      opKind: "chat.thread.create",
      payload: {
        threadId: "thread-talk",
        title: "",
        createdAtMs: 3,
        channelSlug: "planning",
        channelWireId: "wire-planning",
        lane: "chat",
      },
    },
    talk("talk-1", "Who has the tickets?"),
    talk("talk-2", "I do.", "talk-1"),
    talk("talk-3", "Great, thanks.", "talk-2"),
    ...group("wire-food", "food"),
  ]);
  await write("trip/itinerary.md", "# Itinerary\n\nLand at 10:40, then the metro to Baixa-Chiado.");
  await write("trip/packing.md", "# Packing\n\nWalking shoes.");
  await owner(`/sync/${workspaceId}/members/invites`, {
    method: "POST",
    body: JSON.stringify({ email: "sam@example.test", workspaceName: "Lisbon trip" }),
  });
  const grantId = storage.db
    .prepare(`SELECT g.grant_id AS grantId FROM sync_relay_share_grants g JOIN sync_relay_shares s ON s.share_id = g.share_id
    WHERE s.workspace_id = ? AND g.principal_user_id = 'sam' AND g.status = 'active'`)
    .get(workspaceId) as { grantId: string } | undefined;
  expect(grantId).toBeDefined();

  try {
    const page = await fixture.newPage();
    await page.goto(`${viewer}/s/workspace/${encodeURIComponent(grantId!.grantId)}`);
    await signIn(page, "sam@example.test");

    const files = page.getByRole("navigation", { name: "Workspace files" });
    await expect(files.getByRole("heading", { level: 1 })).toHaveText("Lisbon trip");
    await expect(page.getByText("Land at 10:40, then the metro to Baixa-Chiado.")).toBeVisible();
    await files.getByRole("treeitem", { name: "packing.md" }).click();
    await expect(page.getByText("Walking shoes.")).toBeVisible();

    const chats = page.getByRole("region", { name: "Chats" });
    await expect(chats.getByText("Hotel is booked.")).toBeVisible();
    await chats.getByRole("textbox", { name: "Message" }).fill("I'll buy the train tickets.");
    await chats.getByRole("button", { name: "Send", exact: true }).click();
    await expect(chats.getByText("I'll buy the train tickets.")).toBeVisible();

    // The owner's desktop reads the member's message from the workspace log, in the Group it was posted to.
    const log = (await (await owner(`/sync/${workspaceId}/log?since=0&limit=500`)).json()) as {
      ops: Array<{ opKind: string; payload?: unknown; payloadJson?: string }>;
    };
    const payloads = log.ops.map((op) => ({
      opKind: op.opKind,
      ...((op.payload ?? JSON.parse(op.payloadJson ?? "{}")) as {
        body?: string;
        threadId?: string;
        authorUserId?: string;
        channelWireId?: string;
      }),
    }));
    const posted = payloads.find(
      (op) => op.opKind === "chat.message.append" && op.body === "I'll buy the train tickets.",
    );
    expect(posted).toMatchObject({ authorUserId: "sam" });
    expect(
      payloads.find((op) => op.opKind === "chat.thread.create" && op.threadId === posted!.threadId),
    ).toMatchObject({ channelWireId: "wire-planning" });

    // The owner's overwrite of the open page and next file reach the browser without a reload; the other Group counts its message.
    await files.getByRole("treeitem", { name: "itinerary.md" }).click();
    await write(
      "trip/itinerary.md",
      "# Itinerary\n\nLand at 10:40, then the 11:15 train to Sintra.",
    );
    await expect(page.getByText("Land at 10:40, then the 11:15 train to Sintra.")).toBeVisible();
    await write("trip/budget.md", "# Budget\n\nHotel 780, flights 640.");
    await files.getByRole("treeitem", { name: "budget.md" }).click();
    await expect(page.getByText("Hotel 780, flights 640.")).toBeVisible();
    await append([message("wire-food", "food-1", "Cervejaria Ramiro on Friday?")]);
    await expect(chats.getByRole("button", { name: "All Groups" })).toContainText("1");

    // Sam comments on the itinerary. The owner's desktop reads a thread on that file, written by Sam.
    await files.getByRole("treeitem", { name: "itinerary.md" }).click();
    await page.getByRole("tab", { name: "Comments" }).click();
    const comments = page.getByRole("region", { name: "Comments" });
    await expect(comments.getByText("No comments yet.")).toBeVisible();
    await comments.getByRole("textbox", { name: "Comment" }).fill("Can we take the earlier train?");
    await comments.getByRole("button", { name: "Send", exact: true }).click();
    await expect(comments.getByText("Can we take the earlier train?")).toBeVisible();
    const after = (await (
      await owner(`/sync/${workspaceId}/log?since=0&limit=500`)
    ).json()) as typeof log;
    const ops = after.ops.map((op) => ({
      opKind: op.opKind,
      ...((op.payload ?? JSON.parse(op.payloadJson ?? "{}")) as {
        body?: string;
        threadId?: string;
        authorUserId?: string;
        linkedObjectId?: string;
      }),
    }));
    const comment = ops.find(
      (op) => op.opKind === "chat.message.append" && op.body === "Can we take the earlier train?",
    );
    expect(comment).toMatchObject({ authorUserId: "sam" });
    expect(
      ops.find((op) => op.opKind === "chat.thread.create" && op.threadId === comment!.threadId),
    ).toMatchObject({ linkedObjectId: "object-trip/itinerary.md" });
    await page.screenshot({ path: testInfo.outputPath("member-workspace.png") });

    // Sam's list of workspaces links the one Sam joined.
    await page.goto(`${viewer}/workspaces`);
    await expect(page.getByRole("link", { name: "Lisbon trip" })).toHaveAttribute(
      "href",
      `/s/workspace/${encodeURIComponent(grantId!.grantId)}`,
    );

    // The owner signs in and lands in their own home, on its files while it has no canvas. They open it again from the list,
    // read it, and post in a Group.
    const ownerPage = await fixture.newPage();
    await ownerPage.goto(`${viewer}/workspaces`);
    await signIn(ownerPage, "ana@example.test");
    await expect(ownerPage).toHaveURL(`${viewer}/s/workspace/owner/${workspaceId}`);
    await ownerPage.goto(`${viewer}/workspaces`);
    await expect(ownerPage.getByRole("link", { name: "Lisbon trip" })).toBeVisible();
    await ownerPage.screenshot({ path: testInfo.outputPath("owner-workspaces.png") });
    // Opening a page, as the files do with their first, asks the relay for the owner's live editor, as the phone does. This relay hosts no live pages, so the page reads quietly.
    const ownerOpen = ownerPage.waitForResponse((response) =>
      response.url().endsWith("/api/live/owner-open"),
    );
    await ownerPage.getByRole("link", { name: "Lisbon trip" }).click();
    await expect(ownerPage).toHaveURL(`${viewer}/s/workspace/owner/${workspaceId}`);
    const ownerFiles = ownerPage.getByRole("navigation", { name: "Workspace files" });
    await expect(ownerFiles.getByRole("heading", { level: 1 })).toHaveText("Lisbon trip");
    await ownerFiles.getByRole("treeitem", { name: "budget.md" }).click();
    const opened = await ownerOpen;
    expect(opened.request().postDataJSON()).toEqual({ workspaceId, path: "trip/budget.md" });
    expect([opened.status(), await opened.json()]).toEqual([
      409,
      { ok: false, code: "live_hosting_unsupported" },
    ]);
    await expect(ownerPage.getByText("Hotel 780, flights 640.")).toBeVisible();
    await expect(ownerPage.getByText("Opening the file…")).toHaveCount(0);
    await expect(ownerPage.locator(".workspace-toast")).toHaveCount(0);
    await expect(ownerPage.locator("header + .page-band")).toHaveText("");
    await expect(ownerPage.getByRole("button", { name: "Try again" })).toHaveCount(0);
    await ownerPage.screenshot({ path: testInfo.outputPath("owner-live.png") });
    await expect(ownerPage.getByText("Owner", { exact: true })).toBeVisible();
    const ownerChats = ownerPage.getByRole("region", { name: "Chats" });
    await expect(ownerChats.getByText("I'll buy the train tickets.")).toBeVisible();
    await ownerChats.getByRole("textbox", { name: "Message" }).fill("Thanks, Sam.");
    await ownerChats.getByRole("button", { name: "Send", exact: true }).click();
    await expect(ownerChats.getByText("Thanks, Sam.")).toBeVisible();
    // The owner's desktop reads the post from the log as a message of theirs, from their browser, in that Group.
    const ownerLog = (await (await owner(`/sync/${workspaceId}/log?since=0&limit=500`)).json()) as {
      ops: Array<{ opKind: string; originId: string; payload?: unknown; payloadJson?: string }>;
    };
    const ownerOps = ownerLog.ops.map((op) => ({
      opKind: op.opKind,
      originId: op.originId,
      ...((op.payload ?? JSON.parse(op.payloadJson ?? "{}")) as {
        body?: string;
        threadId?: string;
      }),
    }));
    const thanks = ownerOps.find(
      (op) => op.opKind === "chat.message.append" && op.body === "Thanks, Sam.",
    );
    expect(thanks).toMatchObject({ authorUserId: "owner", originId: "relay:owner-browser:owner" });
    expect(
      ownerOps.find((op) => op.opKind === "chat.thread.create" && op.threadId === thanks!.threadId),
    ).toMatchObject({ channelWireId: "wire-planning" });
    await ownerPage.screenshot({ path: testInfo.outputPath("owner-chat.png") });
    // The owner mentions their agent, whose only computer is offline. Only the owner's page says it waits.
    storage.replaceChatRunners({
      accountId: "owner",
      workspaceId,
      installId: "laptop",
      computerLabel: "Ana's laptop",
      runners: [{ agentId: "claude", handle: "claude", displayName: "Claude", enabled: true }],
      nowMs: Date.now(),
    });
    await ownerChats
      .getByRole("textbox", { name: "Message" })
      .fill("@claude book the Sintra train");
    await ownerChats.getByRole("button", { name: "Send", exact: true }).click();
    const waiting = ownerChats.locator(".chat-message", { hasText: "book the Sintra train" });
    await expect(waiting.locator(".chat-wake")).toHaveText("Claude is waiting for a computer");
    await expect(ownerChats.getByText("Ana's laptop")).toHaveCount(0);
    await waiting.screenshot({ path: testInfo.outputPath("owner-wake-light.png") });
    await ownerPage.emulateMedia({ colorScheme: "dark" });
    await waiting.screenshot({ path: testInfo.outputPath("owner-wake-dark.png") });
    await ownerPage.emulateMedia({ colorScheme: "light" });
    await page.goto(`${viewer}/s/workspace/${encodeURIComponent(grantId!.grantId)}`);
    await expect(chats.getByText("@claude book the Sintra train")).toBeVisible();
    await expect(page.locator(".chat-wake")).toHaveCount(0);
    // A reply to a reply joins its first message's thread, as on the desktop.
    await chats.getByRole("tab", { name: "Chat", exact: true }).click();
    await expect(chats.getByText("Who has the tickets?")).toBeVisible();
    await expect(chats.getByText("Great, thanks.")).toHaveCount(0);
    await chats.getByRole("button", { name: "2 replies", exact: true }).click();
    await expect(chats.getByText("Great, thanks.")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("member-chat-thread.png") });
    // A write from the owner's computer reaches the open page without a reload.
    await write("trip/budget.md", "# Budget\n\nHotel 780, flights 640, train 30.");
    await expect(ownerPage.getByText("Hotel 780, flights 640, train 30.")).toBeVisible();
    await ownerPage.screenshot({ path: testInfo.outputPath("owner-workspace.png") });
    expect(failures).toEqual([]);
  } finally {
    await fixture.close();
  }
});
