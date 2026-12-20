import { expect, test, type Page } from "@playwright/test";
import { sendCliRequest } from "@dohc/cli/client";
import {
  CLI_PROTOCOL_VERSION,
  type CliRequestWithoutToken,
  type CliResultByVerb,
  type CliVerb,
} from "@dohc/cli/protocol";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { assertDesktopEngineHealthy, launchDesktopApp } from "./helpers/desktopApp";
import { waitForCliEndpoint } from "./helpers/dohcCli";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import { ydocUpdateAuthors } from "./helpers/engineDb";
import {
  cleanupDesktopWorkspace,
  closeHomeFile,
  createTempWorkspace,
  openHomeFile,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceFile,
  waitForWorkspaceReady,
  writeWorkspaceFiles,
  type TempWorkspace,
} from "./helpers/workspace";

// An agent reads and edits live documents through the hop its MCP tools use:
// the desktop's authenticated CLI socket. `requestCli` in
// packages/mcp/src/tools.ts sends the same request, with actor "agent" and the
// name the MCP client gave itself. The person keeps typing in the document
// while the agent's edit arrives.

type Desktop = Awaited<ReturnType<typeof launchDesktopApp>>;
// A verb's arguments without cwd and actor, kept apart for each form, such as
// chat's by thread and by group.
type AgentArgs<Args> = Args extends unknown ? Omit<Args, "cwd" | "actor"> : never;

async function agentCli<Verb extends CliVerb>(
  temp: TempWorkspace,
  verb: Verb,
  args: AgentArgs<Extract<CliRequestWithoutToken, { verb: Verb }>["args"]>,
): Promise<CliResultByVerb[Verb]> {
  const request = {
    protocolVersion: CLI_PROTOCOL_VERSION,
    verb,
    args: { cwd: temp.rootPath, actor: "agent" as const, ...args },
  } as unknown as Extract<CliRequestWithoutToken, { verb: Verb }>;
  return await sendCliRequest<Verb>(request, { stateDir: temp.homeDir });
}

async function openDocument(page: Page, path: string): Promise<void> {
  // The open file covers the canvas, so close it before picking the next one.
  await closeHomeFile(page);
  await openHomeFile(page, path);
  // The engine session is live once the local editor's Edit toggle is gone.
  await expect(page.getByTestId("markdown-edit-toggle")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId("markdown-editor")).toBeVisible();
}

// Holds main's handler for the editor's Y.Doc updates behind a gate the test
// opens. Electron looks the handler up on each invoke, so swapping the entry
// holds every update the editor sends until release.
type InvokeHandlers = Map<string, (...args: unknown[]) => unknown>;
type HeldUpdates = { __dohcReleaseEditorUpdates?: () => void };

async function holdEditorUpdates(desktop: Desktop): Promise<void> {
  await desktop.app.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: InvokeHandlers })._invokeHandlers;
    const channel = "desktop:engine-ydoc-apply-update";
    const original = handlers.get(channel);
    if (!original) throw new Error("main has no editor update handler");
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    handlers.set(channel, async (...args: unknown[]) => {
      await gate;
      return await original(...args);
    });
    (globalThis as HeldUpdates).__dohcReleaseEditorUpdates = () => {
      handlers.set(channel, original);
      open();
    };
  });
}

async function releaseEditorUpdates(desktop: Desktop): Promise<void> {
  await desktop.app.evaluate(() => {
    const release = (globalThis as HeldUpdates).__dohcReleaseEditorUpdates;
    if (!release) throw new Error("editor updates are not held");
    release();
  });
}

async function fileText(temp: TempWorkspace, path: string): Promise<string> {
  return await readFile(join(temp.rootPath, path), "utf8").catch(() => "");
}

test("@restart-durability-person-agent a document remains editable by its person and agent after restart", async ({}, testInfo) => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  const path = "notes/lifecycle.md";
  const timings: Array<{ step: string; seconds: number }> = [];
  const launches: Desktop[] = [];
  let desktop: Desktop | null = null;
  const step = async <Result>(name: string, action: () => Promise<Result>): Promise<Result> => {
    const started = performance.now();
    try {
      return await test.step(name, action);
    } finally {
      timings.push({ step: name, seconds: (performance.now() - started) / 1000 });
    }
  };

  try {
    await writeWorkspaceFiles(temp, [{ path: "notes/readme.md", contents: "# Notes\n" }]);
    const workspace = await step("initial workspace and agent endpoint ready", async () => {
      desktop = await launchDesktopApp({ workspace: temp });
      launches.push(desktop);
      const opened = await openWorkspaceFromFirstRun(desktop.page, temp);
      await waitForWorkspaceFile(desktop.page, opened.workspaceId, "notes/readme.md");
      await waitForCliEndpoint(temp.homeDir);
      return opened;
    });
    await step("agent creates document", async () => {
      expect(
        await agentCli(temp, "documentCreate", {
          agent: "e2e-lifecycle-agent",
          path,
          markdown: "# Lifecycle\n\nAgent draft before restart.\n\nThe person continues here.\n",
        }),
      ).toEqual({ ok: true, path });
    });
    const first = launches[0]!;
    await step("created document opens for the person", async () => {
      await waitForWorkspaceFile(first.page, workspace.workspaceId, path);
      await openDocument(first.page, path);
      await expect(first.page.getByTestId("markdown-editor")).toContainText(
        "Agent draft before restart.",
      );
    });
    await step("agent reads and edits open document", async () => {
      const read = await agentCli(temp, "documentRead", { path });
      expect(read).toMatchObject({
        ok: true,
        markdown: expect.stringContaining("Agent draft before restart."),
      });
      expect(
        await agentCli(temp, "documentEdit", {
          agent: "e2e-lifecycle-agent",
          path,
          find: "Agent draft before restart.",
          replacement: "Agent saved before restart.",
        }),
      ).toMatchObject({ ok: true, path, changed: true });
    });
    await step("first agent edit appears and settles", async () => {
      await expect(first.page.getByTestId("markdown-editor")).toContainText(
        "Agent saved before restart.",
      );
      await expect(first.page.getByTestId("markdown-save-state")).toHaveAttribute(
        "data-state",
        "saved",
      );
      await expect
        .poll(() => fileText(temp, path), { timeout: 30_000 })
        .toContain("Agent saved before restart.");
    });
    await step("restart opens the same workspace and document", async () => {
      await first.close();
      desktop = null;
      desktop = await launchDesktopApp({ workspace: temp });
      launches.push(desktop);
      const reopened = await openWorkspaceFromFirstRun(desktop.page, temp);
      expect(reopened.workspaceId).toBe(workspace.workspaceId);
      await waitForWorkspaceFile(desktop.page, workspace.workspaceId, path);
      await waitForCliEndpoint(temp.homeDir);
      await openDocument(desktop.page, path);
      await expect(desktop.page.getByTestId("markdown-editor")).toContainText(
        "Agent saved before restart.",
      );
    });
    const second = launches[1]!;
    await step("agent reads and edits after restart", async () => {
      const read = await agentCli(temp, "documentRead", { path });
      expect(read).toMatchObject({
        ok: true,
        markdown: expect.stringContaining("Agent saved before restart."),
      });
      expect(
        await agentCli(temp, "documentEdit", {
          agent: "e2e-lifecycle-agent",
          path,
          find: "Agent saved before restart.",
          replacement: "Agent continued after restart.",
        }),
      ).toMatchObject({ ok: true, path, changed: true });
      await expect(second.page.getByTestId("markdown-editor")).toContainText(
        "Agent continued after restart.",
      );
    });
    await step("person continues typing in the reopened document", async () => {
      await second.page
        .getByTestId("markdown-editor")
        .getByText("The person continues here.")
        .click();
      await second.page.keyboard.press("End");
      await second.page.keyboard.type(" Human continued after restart.");
      await expect(second.page.getByTestId("markdown-editor")).toContainText(
        "The person continues here. Human continued after restart.",
      );
    });
    await step("editor, agent read, and saved file agree", async () => {
      await expect(second.page.getByTestId("markdown-save-state")).toHaveAttribute(
        "data-state",
        "saved",
      );
      await expect
        .poll(
          async () => {
            const read = await agentCli(temp, "documentRead", { path });
            const disk = await fileText(temp, path);
            return (
              read.ok &&
              read.markdown === disk &&
              disk.includes("Agent continued after restart.") &&
              disk.includes("The person continues here. Human continued after restart.")
            );
          },
          { timeout: 30_000 },
        )
        .toBe(true);
      await expect(second.page.getByTestId("markdown-editor")).toContainText(
        "Agent continued after restart.",
      );
      await second.page.screenshot({ path: testInfo.outputPath("document-after-restart.png") });
      for (const launch of launches) {
        expect(launch.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
        assertDesktopEngineHealthy(launch.logs);
      }
    });
  } finally {
    try {
      await cleanupDesktopWorkspace(desktop, temp);
    } finally {
      await testInfo.attach("document lifecycle timings", {
        body: JSON.stringify({ platform: process.platform, steps: timings }, null, 2),
        contentType: "application/json",
      });
    }
  }
});

test("an agent's edit merges into a document the person is typing in", async ({}, testInfo) => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: Desktop | null = null;

  try {
    await writeWorkspaceFiles(temp, [
      {
        path: "notes/plan.md",
        contents: "# Plan\n\nThe person writes here.\n\nThe agent edits this line.\n",
      },
      { path: "notes/closed.md", contents: "# Closed\n\nNobody has this open.\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "notes/plan.md");
    await waitForCliEndpoint(temp.homeDir);
    await openDocument(page, "notes/plan.md");

    // The person puts the cursor at the end of their paragraph and types.
    const editor = page.getByTestId("markdown-editor");
    await editor.getByText("The person writes here.").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Typed before.");
    await expect
      .poll(
        async () => {
          const read = await agentCli(temp, "documentRead", { path: "notes/plan.md" });
          return read.ok && read.markdown.includes("Typed before.");
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    // Main now holds the editor's updates until the test lets them through,
    // so the person's next typing is in their editor but not in main while
    // the agent edits. A barrier the test opens, not a timer.
    await holdEditorUpdates(desktop);
    try {
      await page.keyboard.type(" Queued.");
      await expect(editor).toContainText("Typed before. Queued.");

      const during = await agentCli(temp, "documentRead", { path: "notes/plan.md" });
      if (!during.ok) throw new Error(during.reason);
      expect(during.markdown).toContain("The person writes here. Typed before.");
      expect(during.markdown).not.toContain("Queued.");
      for (const edit of [
        { find: "person writes here", replacement: "person wrote here" },
        {
          find: "The agent edits this line.",
          replacement: "The agent edited this line.\n\n## Added by the agent\n\nA new section.",
        },
        { find: "The person wrote here.", replacement: "# The person wrote here." },
      ]) {
        await expect(
          agentCli(temp, "documentEdit", { agent: "e2e-agent", path: "notes/plan.md", ...edit }),
        ).resolves.toEqual({
          ok: true,
          path: "notes/plan.md",
          changed: true,
          warning: expect.stringContaining("Someone may be changing this document"),
        });
      }
    } finally {
      await releaseEditorUpdates(desktop);
    }
    await page.keyboard.type(" Typed after.");

    const heading = "The person wrote here. Typed before. Queued. Typed after.";
    await expect(
      editor.getByRole("heading", { name: heading, exact: true, level: 1 }),
    ).toBeVisible();
    await expect(editor).toContainText("The agent edited this line.");
    await expect(editor.getByRole("heading", { name: "Added by the agent" })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("agent-edit-merged.png") });

    const merged = `# Plan\n\n# ${heading}\n\nThe agent edited this line.\n\n## Added by the agent\n\nA new section.\n`;
    await expect
      .poll(
        async () => {
          const next = await agentCli(temp, "documentRead", { path: "notes/plan.md" });
          return next.ok ? next.markdown : next.reason;
        },
        { timeout: 30_000 },
      )
      .toBe(merged);
    await expect.poll(() => fileText(temp, "notes/plan.md"), { timeout: 30_000 }).toBe(merged);

    // The engine records the agent's update as the unnamed agent's, since no
    // dohc run started it, and the person's typing as a person's.
    const authors = ydocUpdateAuthors(temp.rootPath);
    expect(authors).toContainEqual({ actorOriginId: "dohc-mcp", actorKind: "agent" });
    expect(authors.some((author) => author.actorKind === "human")).toBe(true);

    const closed = await agentCli(temp, "documentEdit", {
      path: "notes/closed.md",
      replacement: "Added with no editor open.",
    });
    expect(closed).toEqual({ ok: true, path: "notes/closed.md", changed: true });
    expect(await fileText(temp, "notes/closed.md")).toContain("Added with no editor open.");
    await openDocument(page, "notes/closed.md");
    await expect(page.getByTestId("markdown-editor")).toContainText("Added with no editor open.");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("an agent reads a document in a received share, and can't edit it", async () => {
  const temp = await createTempWorkspace();
  const path = "shared-with-me/trip/notes.md";
  let desktop: Desktop | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      { path: "notes/readme.md", contents: "# Notes\n" },
      { path, contents: "# Trip\n\nShared with me.\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const opened = await openWorkspaceFromFirstRun(desktop.page, temp);
    await waitForWorkspaceFile(desktop.page, opened.workspaceId, "notes/readme.md");
    await waitForCliEndpoint(temp.homeDir);
    expect(await agentCli(temp, "documentRead", { path })).toEqual({
      ok: true,
      path,
      markdown: "# Trip\n\nShared with me.\n",
    });
    expect(
      await agentCli(temp, "documentEdit", {
        agent: "e2e-share-reader",
        path,
        find: "Shared with me.",
        replacement: "Changed.",
      }),
    ).toMatchObject({ ok: false });
    expect(await fileText(temp, path)).toBe("# Trip\n\nShared with me.\n");
  } finally {
    if (desktop) await cleanupDesktopWorkspace(desktop, temp);
    else await temp.cleanup();
  }
});

test("an agent creates a document and comments on it where the person reads comments", async ({}, testInfo) => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: Desktop | null = null;

  try {
    await writeWorkspaceFiles(temp, [{ path: "notes/readme.md", contents: "# Notes\n" }]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "notes/readme.md");
    await waitForCliEndpoint(temp.homeDir);

    const created = await agentCli(temp, "documentCreate", {
      agent: "e2e-agent",
      path: "notes/itinerary.md",
      markdown: "# Kyoto\n\n## Friday 14\n\n- Fushimi Inari at dawn",
    });
    expect(created).toEqual({ ok: true, path: "notes/itinerary.md" });
    expect(await fileText(temp, "notes/itinerary.md")).toContain("## Friday 14");
    await expect(
      agentCli(temp, "documentCreate", {
        path: "notes/itinerary.md",
        markdown: "Again",
      }),
    ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining("already exists") });

    await waitForWorkspaceFile(page, workspace.workspaceId, "notes/itinerary.md");
    await openDocument(page, "notes/itinerary.md");
    const editor = page.getByTestId("markdown-editor");
    await expect(editor.getByRole("heading", { name: "Friday 14" })).toBeVisible();
    await expect(editor).toContainText("Fushimi Inari at dawn");

    // The file opens with no comments, so its comments stay closed.
    const modal = page.getByTestId("canvas-file-modal");
    const toggle = modal.getByTestId("file-comments-toggle");
    await expect(toggle).toHaveText("Comments");
    await expect(modal.getByTestId("file-comments")).toBeHidden();

    // The agent comments on a passage right after the person opened the file,
    // quoting the Markdown it read. Finding the file first waits for dohc to
    // finish capturing the workspace, which an open editor on the new file
    // does not hold up.
    const comment = await agentCli(temp, "fileChatStart", {
      path: "notes/itinerary.md",
      title: "Friday plan",
      body: "> - Fushimi Inari at **dawn**\n\nDawn is 5:40. Should we leave the hotel at 5?",
    });
    if (!comment.ok) throw new Error(`fileChatStart failed: ${comment.reason}`);
    const threadId = comment.threadId;
    await expect(
      agentCli(temp, "fileChats", { path: "notes/itinerary.md" }),
    ).resolves.toMatchObject({ ok: true, threads: [{ id: threadId, title: "Friday plan" }] });

    // It arrives in the open file: counted, and highlighted where it points.
    await expect(toggle).toHaveText("Comments1");
    const highlight = editor.locator(`[data-comment-thread="${threadId}"]`);
    await expect(highlight.first()).toBeVisible({ timeout: 30_000 });
    await expect(modal.getByTestId("file-comments")).toBeHidden();
    await highlight.first().click();

    const card = modal.locator(`[data-testid="file-comment"][data-thread-id="${threadId}"]`);
    await expect(card).toHaveAttribute("aria-current", "true");
    await expect(card.getByTestId("file-comment-title")).toHaveText("Friday plan");
    await expect(card.getByTestId("file-comment-quote")).toContainText("Fushimi Inari at");
    await expect(card.getByTestId("file-comment-body")).toHaveText(
      "Dawn is 5:40. Should we leave the hotel at 5?",
    );
    await expect(
      card.locator('[data-testid="file-comment-message"][data-author-kind="agent"]'),
    ).toHaveCount(1);

    const reply = card.getByTestId("file-comment-reply-composer");
    await reply.fill("Yes, 5 is fine.");
    await reply.press("Enter");
    await expect
      .poll(
        async () => {
          const chat = await agentCli(temp, "chat", { threadId });
          return chat.ok && "messages" in chat
            ? chat.messages.map((message) => [message.authorKind, message.body])
            : [];
        },
        { timeout: 30_000 },
      )
      .toEqual([
        ["agent", expect.stringContaining("Dawn is 5:40. Should we leave the hotel at 5?")],
        ["human", "Yes, 5 is fine."],
      ]);
    await expect(card.getByTestId("file-comment-message")).toHaveCount(2);

    // The person comments on a passage of their own, and the agent reads it with its quote.
    await editor.getByRole("heading", { name: "Friday 14" }).click({ clickCount: 3 });
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    const draft = modal.getByTestId("file-comment-draft-composer");
    await expect(draft).toBeFocused();
    await draft.fill("Book the early train.");
    await draft.press("Enter");
    await expect(toggle).toHaveText("Comments2");
    const listed = await agentCli(temp, "fileChats", { path: "notes/itinerary.md" });
    if (!listed.ok) throw new Error(`fileChats failed: ${listed.reason}`);
    const mine = listed.threads.find((thread) => thread.id !== threadId);
    if (!mine) throw new Error("the person's comment is not listed");
    const read = await agentCli(temp, "chat", { threadId: mine.id });
    expect(read.ok && "messages" in read ? read.messages.map((m) => m.body) : []).toEqual([
      "> Friday 14\n\nBook the early train.",
    ]);

    // The agent resolves the person's comment with a ✅, as dohc_react_to_chat sends it,
    // and it moves under Resolved.
    const latest = read.ok && "messages" in read ? read.messages.at(-1) : undefined;
    if (!latest) throw new Error("the person's comment has no message");
    await expect(
      agentCli(temp, "react", { message: latest.id, emoji: "✅", state: "added" }),
    ).resolves.toMatchObject({ state: "added" });
    await expect(toggle).toHaveText("Comments1");
    const resolved = modal.getByTestId("file-comments-resolved");
    await expect(resolved.locator("summary")).toHaveText("Resolved (1)");
    await resolved.locator("summary").click();
    await expect(
      resolved.locator(`[data-thread-id="${mine.id}"]`).getByTestId("file-comment-resolved-by"),
    ).toContainText("Resolved by");

    // The person resolves the agent's: its highlight goes, and the agent reads the ✅.
    await card.getByTestId("file-comment-resolve").click();
    await expect(toggle).toHaveText("Comments");
    await expect(resolved.locator("summary")).toHaveText("Resolved (2)");
    await expect(highlight).toHaveCount(0);
    await expect
      .poll(async () => {
        const chat = await agentCli(temp, "chat", { threadId });
        return chat.ok && "messages" in chat ? chat.messages.at(-1)?.reactions : undefined;
      })
      .toEqual([expect.objectContaining({ emoji: "✅", authorKind: "human" })]);
    // The agent's list says which comments are resolved, and what each one quotes.
    const after = await agentCli(temp, "fileChats", { path: "notes/itinerary.md" });
    expect(
      after.ok && after.threads.map(({ id, quote, resolved }) => ({ id, quote, resolved })),
    ).toEqual(
      expect.arrayContaining([
        { id: mine.id, quote: "Friday 14", resolved: true },
        { id: threadId, quote: expect.any(String), resolved: true },
      ]),
    );
    await page.screenshot({ path: testInfo.outputPath("agent-comment.png") });
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a Notice about a reply opens its file with that reply in view", async ({}, testInfo) => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: Desktop | null = null;
  let relay: SyncRelayHandle | null = null;
  const owner = "comment-reply-notice-owner";
  const token = `test:${owner}`;
  const workspaceId = "comment-reply-notice";
  try {
    // Notices about messages reach a person through their server.
    relay = await spawnSyncRelay({ dbPath: join(temp.baseDir, "relay", "relay.sqlite") });
    const claim = await fetch(`${relay.baseUrl}/sync/workspaces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    expect(claim.ok).toBe(true);
    await seedWorkspaceManifest(temp, workspaceId);
    await seedWorkspaceRegistry(temp, [
      {
        workspaceId,
        rootPath: temp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: owner },
      },
    ]);
    await seedCloudCredentials(temp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId: owner,
      token,
    });
    await writeWorkspaceFiles(temp, [
      { path: "notes/plan.md", contents: "# Plan\n\nLeave at 5.\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { app, page } = desktop;
    await waitForWorkspaceReady(page);
    await waitForWorkspaceFile(page, workspaceId, "notes/plan.md");
    await waitForCliEndpoint(temp.homeDir);

    // A long conversation on the file, so its card is taller than the column.
    const comment = await agentCli(temp, "fileChatStart", {
      path: "notes/plan.md",
      title: "Timing",
      body: "Is 5 too early?",
    });
    if (!comment.ok) throw new Error(`fileChatStart failed: ${comment.reason}`);
    const thread = comment.threadId;
    for (let turn = 1; turn <= 12; turn += 1)
      await agentCli(temp, "reply", {
        thread,
        body: `Point ${turn}: ${"the first train, the walk up, and where we eat after. ".repeat(4)}`,
        attachments: [],
        needsDecision: false,
      });
    const read = await agentCli(temp, "chat", { threadId: thread });
    const last = read.ok && "messages" in read ? read.messages.at(-1) : undefined;
    if (!last) throw new Error("the comment has no replies");

    await fetch(`${relay.baseUrl}/sync/notices`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        noticeId: "plan-reply",
        recipientUserId: owner,
        workspaceId,
        kind: "mention",
        title: "Kit replied about the plan",
        body: "Point 12",
        target: { thread, message: last.id },
        originInstallId: "another-computer",
      }),
    }).then((posted) => expect(posted.status).toBe(200));
    // Main reads the account's Notices when a window gains focus.
    await app.evaluate(({ app, BrowserWindow }) =>
      app.emit("browser-window-focus", {}, BrowserWindow.getAllWindows()[0]!),
    );
    await page.getByTestId("notice-center-toggle").click();
    const row = page
      .getByTestId("notice-center")
      .locator('li[data-testid^="sent-notice-"]')
      .filter({ hasText: "Kit replied about the plan" });
    await expect(row).toHaveCount(1, { timeout: 60_000 });
    await row.click();

    const card = page
      .getByTestId("canvas-file-modal")
      .locator(`[data-testid="file-comment"][data-thread-id="${thread}"]`);
    await expect(card).toHaveAttribute("aria-current", "true");
    await expect(card.getByTestId("file-comment-message")).toHaveCount(13);
    await expect(card.getByText("Point 12:")).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("reply-in-view.png") });
  } finally {
    // The relay's database is in the workspace's folder, so it stops first.
    await cleanupDesktopWorkspace(desktop, {
      cleanup: async () => {
        await relay?.stop();
        await temp.cleanup();
      },
    });
  }
});

// Before an agent changes versions, the window saves what the person typed.
// Main holds the typing until the window has heard the change is coming, so
// the change can only keep it by waiting for the window.
test("an agent's version change keeps what the person typed but main had not seen", async () => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: Desktop | null = null;

  try {
    await writeWorkspaceFiles(temp, [
      { path: "notes/plan.md", contents: "# Plan\n\nThe person writes here.\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "notes/plan.md");
    await waitForCliEndpoint(temp.homeDir);
    await openDocument(page, "notes/plan.md");
    await page.evaluate(() => {
      const heard: string[] = [];
      (globalThis as { __dohcRounds?: string[] }).__dohcRounds = heard;
      window.dohcDesktop!.onVersionRound((message) => heard.push(message.kind));
    });

    const editor = page.getByTestId("markdown-editor");
    await editor.getByText("The person writes here.").click();
    await page.keyboard.press("End");
    await holdEditorUpdates(desktop);
    await page.keyboard.type(" Queued.");
    await expect(editor).toContainText("The person writes here. Queued.");

    const creating = agentCli(temp, "versionCreate", { name: "Ideas" });
    await expect
      .poll(() => page.evaluate(() => (globalThis as { __dohcRounds?: string[] }).__dohcRounds), {
        timeout: 30_000,
      })
      .toEqual(["begin"]);
    await releaseEditorUpdates(desktop);
    await expect(creating).resolves.toEqual({
      ok: true,
      version: { id: expect.any(String), name: "Ideas" },
    });
    await expect
      .poll(() => fileText(temp, "notes/plan.md"), { timeout: 30_000 })
      .toContain("The person writes here. Queued.");
    await expect(editor).toContainText("The person writes here. Queued.");

    await expect(agentCli(temp, "versionSwitch", { version: "Main" })).resolves.toMatchObject({
      ok: true,
      version: { name: "Main" },
    });
    await expect
      .poll(() => fileText(temp, "notes/plan.md"), { timeout: 30_000 })
      .toContain("The person writes here. Queued.");
    await expect(editor).toContainText("The person writes here. Queued.");
    assertDesktopEngineHealthy(desktop.logs);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("a person learns from a Notice that their agent commented on a file", async ({}, testInfo) => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: Desktop | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      { path: "notes/plan.md", contents: "# Plan\n\nLeave at 5.\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "notes/plan.md");
    await waitForCliEndpoint(temp.homeDir);

    const comment = await agentCli(temp, "fileChatStart", {
      path: "notes/plan.md",
      title: "Timing",
      body: "Is 5 too early? The first train is 5:40.",
    });
    if (!comment.ok) throw new Error(`fileChatStart failed: ${comment.reason}`);

    await page.getByTestId("notice-center-toggle").click();
    const row = page
      .getByTestId("notice-center")
      .locator("li")
      .filter({ hasText: "commented on plan.md" });
    await expect(row).toHaveCount(1, { timeout: 30_000 });
    await expect(row).toContainText("Is 5 too early? The first train is 5:40.");
    // It reads as the agent's comment, not as a run that failed.
    await expect(row.getByRole("button", { name: "Details" })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("agent-comment-notice.png") });
    await row.click();

    const card = page
      .getByTestId("canvas-file-modal")
      .locator(`[data-testid="file-comment"][data-thread-id="${comment.threadId}"]`);
    await expect(card).toHaveAttribute("aria-current", "true");
    await expect(card).toContainText("Is 5 too early?");
    await page.screenshot({ path: testInfo.outputPath("agent-comment-opened.png") });
    assertDesktopEngineHealthy(desktop.logs);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});

test("Open again opens a comment for everyone when the agent resolved it too", async ({}, testInfo) => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  let desktop: Desktop | null = null;
  try {
    await writeWorkspaceFiles(temp, [
      { path: "notes/plan.md", contents: "# Plan\n\nLeave at 5.\n" },
    ]);
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "notes/plan.md");
    await waitForCliEndpoint(temp.homeDir);
    const comment = await agentCli(temp, "fileChatStart", {
      path: "notes/plan.md",
      title: "Timing",
      body: "Is 5 too early?",
    });
    if (!comment.ok) throw new Error(`fileChatStart failed: ${comment.reason}`);

    await openDocument(page, "notes/plan.md");
    const modal = page.getByTestId("canvas-file-modal");
    const card = modal.locator(
      `[data-testid="file-comment"][data-thread-id="${comment.threadId}"]`,
    );
    // The person resolves it, and then the agent does too.
    await card.getByTestId("file-comment-resolve").click();
    const resolved = modal.getByTestId("file-comments-resolved");
    await expect(resolved.locator("summary")).toHaveText("Resolved (1)");
    await expect(
      agentCli(temp, "react", { message: comment.messageId, emoji: "✅", state: "added" }),
    ).resolves.toMatchObject({ state: "added" });
    await resolved.locator("summary").click();
    await expect(card.getByTestId("file-comment-resolved-by")).toHaveText(
      /Resolved by .+, Agent|Resolved by Agent, .+/,
    );

    await card.getByText("Open again").click();
    await expect(resolved).toHaveCount(0);
    await expect(card.getByTestId("file-comment-message").last()).toContainText("Opened again");
    await expect(card.getByTestId("file-comment-resolve")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("opened-again.png") });
    // The agent reads it as open.
    const listed = await agentCli(temp, "fileChats", { path: "notes/plan.md" });
    expect(listed.ok && listed.threads.map(({ resolved: done }) => done)).toEqual([false]);
    assertDesktopEngineHealthy(desktop.logs);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
