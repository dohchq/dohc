import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatasetHistoryPage } from "@dohc/cli/dataset";
import { canvasWidget } from "./helpers/workspace";
import { withReceivedCanvas } from "./helpers/receivedCanvas";

test("@canvas-cutover-shares a received Room reply goes only to my agent until I post", async () => {
  test.setTimeout(300_000);
  const note = {
    post: "Can we confirm the print run?",
    reply:
      "We agreed to avoid backorders. Check the medium shirts against Available before confirming.",
  };
  await withReceivedCanvas(
    async ({ page, dataset, stock, whileOwnerOffline, profileAt, cli, shared, grantId }) => {
      const room = canvasWidget(page, "Room");
      const capture = async (name: string) => {
        const dir = process.env.UI_AUDIT_SHOT_DIR;
        if (!dir) return;
        await mkdir(dir, { recursive: true });
        await room.screenshot({ path: join(dir, name + ".png") });
      };
      const composer = room.getByTestId("chats-lane-composer");
      const root = room.getByTestId("chats-lane-message").filter({ hasText: note.post });
      const replyDraft = room.getByTestId("chats-lane-thread-composer");
      const ask = room.getByRole("region", { name: "Ask my agent" });
      const allow = ask.getByRole("checkbox", { name: /Allow edits/ });
      const add = ask.getByRole("button", { name: "Add to Room draft" });
      const close = ask.getByRole("button", { name: "Close private question" });
      const question = ask.getByRole("textbox", { name: "Question" });
      const send = ask.getByRole("button", { name: "Ask Nova" });
      await expect(root).toBeVisible({ timeout: 30_000 });
      await expect(root.getByTestId("chats-lane-message-author")).toContainText("e2e-canvas-owner");
      const open = async (message: typeof root, expected: string) => {
        // Focus holds the message's actions open. A hover loses them when the list moves under it.
        const button = message.getByRole("button", { name: "Ask my agent" });
        await button.focus();
        await button.click();
        await expect(ask.locator("blockquote")).toHaveText(expected);
        await expect(composer).toHaveCount(0);
        await expect(replyDraft).toHaveCount(0);
      };
      const history = () =>
        dataset<DatasetHistoryPage>({
          action: "history",
          datasetPath: stock.datasetPath,
          limit: 5,
        });
      const before = await history();
      const { datasetId, revision, revisionSha256 } = stock;
      const order = stock.fields["Draft order"]!;
      const initial = await dataset<{
        result: { rows: { id: string; version: number; values: Record<string, number> }[] };
      }>({
        action: "invoke",
        datasetPath: stock.datasetPath,
        revision,
        revisionSha256,
        operationId: stock.op("read").operationId,
        input: { limit: 10 },
        idempotencyKey: crypto.randomUUID(),
      });
      const { id, version, values } = initial.result.rows[0]!;
      expect(values[order]).toBe(20);
      expect(values[stock.fields.Available!]).toBe(18);
      const draft = "Checking with the printer.";
      const owner = await whileOwnerOffline(async () => {
        await composer.fill(draft);
        await root.getByTestId("chats-lane-thread-summary").click();
        await replyDraft.fill("Still checking.");
        const reply = room
          .getByTestId("chats-lane-thread-panel")
          .locator("[data-message-id]")
          .filter({ hasText: note.reply });
        await open(reply, note.reply);
        await ask.getByText("Review what your agent receives").click();
        await expect(ask.locator("details[open]")).toContainText("Account e2e-canvas-owner");
        await ask.getByText("Review what your agent receives").click();
        await ask.getByText(/What your agent can read/).click();
        await expect(ask.getByText("List · Stock")).toBeVisible();
        await expect(ask).not.toContainText("List · Prices");
        await expect(allow).not.toBeChecked();
        await question.fill("How many medium shirts can we print without a backorder?");
        await capture("received-room-reply");
        const request = {
          action: "invoke",
          datasetId,
          revision,
          revisionSha256,
          operationId: stock.op("edit").operationId,
          input: { id, expectedVersion: version, values: { [order]: 18 } },
          idempotencyKey: crypto.randomUUID(),
        };
        await question.fill(
          "Ask MCP " + JSON.stringify({ name: "dohc_collection_access", arguments: { request } }),
        );
        await allow.check();
        await send.click();
        await expect(ask).toContainText('"kind":"invoked"', { timeout: 45_000 });
        await capture("received-room-long-answer");
        await close.click();
        await expect(replyDraft).toHaveValue("Still checking.");
        await replyDraft.press("Escape");
        await expect(composer).toHaveValue(draft);
        await expect(room.getByTestId("chats-lane-message")).toHaveCount(1);
      });
      await expect
        .poll(async () => (await history()).entries[0], { timeout: 30_000 })
        .toMatchObject({
          revision: before.headRevision + 1,
          by: { kind: "person" },
          undo: {
            recordId: id,
            fields: expect.arrayContaining([
              expect.objectContaining({ fieldId: order, value: 20 }),
            ]),
          },
        });
      await profileAt("comment");
      await expect(composer).toHaveValue(draft);
      await open(root, note.post);
      await expect(allow).toHaveCount(0);
      await question.fill("What should I say?");
      await send.click();
      await expect(add).toBeVisible({ timeout: 30_000 });
      await capture("received-room-comment");
      await add.click();
      await expect(composer).toHaveValue(draft + "\n\n> Private answer from claude");
      await expect(room.getByTestId("chats-lane-message")).toHaveCount(1);
      const posted = "We can print 18 medium shirts.";
      await composer.fill(posted);
      await composer.press("Enter");
      const myPost = room.getByTestId("chats-lane-message").filter({ hasText: posted });
      await expect(myPost).toHaveCount(1);
      await expect(myPost.getByTestId("chats-lane-message-author")).toHaveText("You");
      await myPost.hover();
      await expect(myPost.getByRole("button", { name: "Ask my agent" })).toHaveCount(0);
      const printer = owner.page.locator("[data-current-canvas] [data-canvas-room]");
      await expect.soft(printer).toContainText(posted, { timeout: 60_000 });
      await expect
        .soft(printer.getByTestId("chats-lane-message"))
        .toHaveCount(2, { timeout: 5000 });
      await expect(printer).not.toContainText("Private answer");
      await expect(printer).not.toContainText("What should I say?");
      await profileAt("view");
      await expect(composer).toHaveCount(0);
      await open(root, note.post);
      await expect(allow).toHaveCount(0);
      await question.fill("What changed?");
      await send.click();
      await expect(ask.getByRole("button", { name: "Copy answer" })).toBeVisible();
      await expect(add).toHaveCount(0);
      await capture("received-room-view");
      await close.click();
      await open(root, note.post);
      await question.fill("Read it again.");
      await cli("share", "end", shared.shareId, grantId);
      // The ended share can take the question away before the press lands.
      if (await send.isVisible()) await send.click({ timeout: 5_000 }).catch(() => undefined);
      await expect(page.getByText(/This share was ended by/)).toBeVisible();
      await expect(room).toContainText("This Room isn't open to you now.");
      await expect(ask).toHaveCount(0);
      await expect(room).not.toContainText("Private answer");
    },
    { handoff: true, room: note },
  );
});
