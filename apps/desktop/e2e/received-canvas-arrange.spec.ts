import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseCliResult } from "@dohc/cli/protocol";
import { connectDesktopMcp } from "@dohc/mcp/capability-exposure-fixture";
import type { Layout } from "../src/canvasLayout";
import { runDohcCli } from "./helpers/dohcCli";
import { withReceivedCanvas } from "./helpers/receivedCanvas";
import { canvasWidget, openHomeHistory } from "./helpers/workspace";

const near = ({ x, y }: { x: number; y: number }) => `${Math.round(x)}, ${Math.round(y)}`;
// Where a widget shows. The browser keeps fewer digits than the layout does.
const place = async (page: Page, name: string) =>
  near(
    await canvasWidget(page, name).evaluate((card) => {
      const { e: x, f: y } = new DOMMatrix(card.style.transform);
      return { x, y };
    }),
  );

// Someone invited at Edit moves widgets on the owner's canvas by mouse and
// keyboard, and through their agent. Only those positions change in the owner's
// layout. The owner sees who moved what and puts it back, the Room included.
test("@canvas-cutover-shares a person invited at Edit moves widgets, and the owner sees who and undoes it", async () => {
  test.setTimeout(420_000);
  const room = { post: "Load the float at nine.", reply: "I'll bring the ramp." };
  await withReceivedCanvas(
    async ({ owner, ownerRoot, page, folder, reference, profileAt, whileOwnerOffline }) => {
      const layoutPath = join(ownerRoot, folder, "canvas.dohc.json");
      const layout = async () => JSON.parse(await readFile(layoutPath, "utf8")) as Layout;
      const start = await layout();
      const idOf = (ref: string) => start.cards.find((card) => card.reference === ref)!.id;
      const [planId, roomId] = [idOf(reference), idOf("room")];
      const boundsIn = (from: Layout, id: string) =>
        from.cards.find((card) => card.id === id)!.bounds;
      // The owner's layout with the given widgets moved, and nothing else changed.
      const expectOnlyMoved = async (from: Layout, ...ids: string[]) => {
        await expect
          .poll(
            async () => {
              const now = await layout();
              return ids.every(
                (id) => JSON.stringify(boundsIn(now, id)) !== JSON.stringify(boundsIn(from, id)),
              );
            },
            { timeout: 90_000 },
          )
          .toBe(true);
        const now = await layout();
        expect({
          ...now,
          cards: now.cards.map((card) =>
            ids.includes(card.id) ? { ...card, bounds: boundsIn(from, card.id) } : card,
          ),
        }).toEqual(from);
        return now;
      };

      const plan = canvasWidget(page, "Plan");
      await expect(plan).toContainText("Bring the float to the fair.", { timeout: 60_000 });
      const receivedRoom = canvasWidget(page, "Room");
      await expect(receivedRoom.getByTestId("chats-lane-composer")).toBeVisible({
        timeout: 60_000,
      });
      await page.screenshot({ path: test.info().outputPath("before.png") });

      // By mouse.
      const planStart = await place(page, "Plan");
      const grip = (await plan.locator(".cv-grip").boundingBox())!;
      await page.mouse.move(grip.x + 20, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(grip.x + 120, grip.y + grip.height / 2 + 60, { steps: 12 });
      await page.mouse.up();
      expect(await place(page, "Plan")).not.toBe(planStart);
      const dragged = await expectOnlyMoved(start, planId);
      await expect.poll(() => place(page, "Plan")).toBe(near(boundsIn(dragged, planId)));
      await page.screenshot({ path: test.info().outputPath("after.png") });

      // The agent moves the same widget, and this person's window follows.
      const config = await profileAt("edit");
      const agent = await connectDesktopMcp(config);
      const recipientCli = (...args: string[]) =>
        runDohcCli({ homeDir: config.home, rootPath: config.workspacePath }, ["--json", ...args]);
      const widget = async () =>
        parseCliResult(
          "canvasRead",
          (await agent.callTool({ name: "dohc_read_canvas", arguments: { canvas: folder } }))
            .structuredContent,
        ).widgets.find((entry) => entry.id === planId)!;
      let moved: Layout;
      try {
        const before = await widget();
        const bounds = { ...before.bounds, x: before.bounds.x + 40, width: 520 };
        const input = { canvas: folder, widgetId: planId, revision: before.revision, bounds };
        const update = await agent.callTool({ name: "dohc_update_widget", arguments: input });
        expect(update.isError, JSON.stringify(update.content)).not.toBe(true);
        await expect.poll(() => place(page, "Plan"), { timeout: 30_000 }).toBe(near(bounds));
        moved = await expectOnlyMoved(dragged, planId);
        expect(boundsIn(moved, planId)).toEqual(bounds);
        // Resized, its menu offers its usual size and never Remove.
        await plan.getByRole("button", { name: "Widget settings", exact: true }).click();
        await expect(page.getByRole("menuitem")).toHaveText([
          "Copy as Markdown",
          "Export",
          "Reset size",
        ]);
        await page.keyboard.press("Escape");
        // The same request again is out of date, and the Room is not the agent's to move.
        const again = await agent.callTool({
          name: "dohc_update_widget",
          arguments: { ...input, bounds: { ...bounds, x: bounds.x + 80 } },
        });
        expect(again.isError).toBe(true);
        await expect(
          recipientCli(
            ...["canvas", "update", roomId, "--revision", before.revision!],
            ...["--bounds", JSON.stringify(boundsIn(start, roomId))],
          ),
        ).rejects.toThrow();
      } finally {
        await agent.close();
      }

      // The Room moves by keyboard, and stays the same Room with its history for both people.
      await receivedRoom.locator(".cv-grip").focus();
      await page.keyboard.press("ArrowLeft");
      const withRoom = await expectOnlyMoved(moved, roomId);
      expect(withRoom.roomId).toBe(start.roomId);
      await expect(receivedRoom).toContainText(room.post);
      await expect(canvasWidget(owner.page, "Room")).toContainText(room.post);

      // The owner's History folds these moves under who made them. Restore undoes the latest
      // one, which puts the Room's widget back.
      const history = await openHomeHistory(owner.page);
      const latest = (within: Locator) =>
        within
          .locator(
            `[data-testid="engine-moment-open"][data-moment-path="${folder}/canvas.dohc.json"]`,
          )
          .first();
      await expect(latest(history)).toContainText("e2e-canvas-recipient");
      await owner.page.screenshot({ path: test.info().outputPath("history.png") });
      await latest(history).click();
      await owner.page.screenshot({ path: test.info().outputPath("history-move.png") });
      await history.getByTestId("engine-diff-restore-file").click();
      await expect(history.getByTestId("engine-diff-undo-restore")).toBeVisible();
      expect(await layout()).toEqual(moved);
      await history.getByRole("button", { name: "Close", exact: true }).click();
      await expect(canvasWidget(owner.page, "Room")).toContainText(room.post);
      await expect
        .poll(() => place(page, "Room"), { timeout: 90_000 })
        .toBe(near(boundsIn(start, roomId)));

      // A move made while the owner's computer is off reaches it when it is back.
      const nudgePlan = async () => {
        const last = await place(page, "Plan");
        await plan.locator(".cv-grip").focus();
        await page.keyboard.press("ArrowDown");
        await expect.poll(() => place(page, "Plan")).not.toBe(last);
      };
      const { page: back } = await whileOwnerOffline(nudgePlan);
      const nudged = await expectOnlyMoved(moved, planId);
      await expect(latest(await openHomeHistory(back))).toContainText("Moved widgets");
      await back.screenshot({ path: test.info().outputPath("history-alone.png") });

      // The owner's computer moves the Room before it has this person's next move. Both stay.
      await whileOwnerOffline(async () => {
        await nudgePlan();
        const apart = await layout();
        boundsIn(apart, roomId).y += 40;
        await writeFile(layoutPath, `${JSON.stringify(apart, null, 2)}\n`);
      });
      const both = await expectOnlyMoved(nudged, planId, roomId);
      expect(boundsIn(both, roomId).y).toBe(boundsIn(nudged, roomId).y + 40);
      await expect
        .poll(() => place(page, "Room"), { timeout: 90_000 })
        .toBe(near(boundsIn(both, roomId)));

      // At View nothing moves, here or through the agent.
      const revision = JSON.parse((await recipientCli("canvas", "show")).stdout).widgets.find(
        (entry: { id: string }) => entry.id === planId,
      ).revision as string;
      await profileAt("view");
      await expect(page.locator(".cv-edge")).toHaveCount(0);
      const settled = await layout();
      await expect(
        recipientCli(
          ...["canvas", "update", planId, "--revision", revision],
          ...["--bounds", JSON.stringify(boundsIn(start, planId))],
        ),
      ).rejects.toThrow();
      expect(await layout()).toEqual(settled);
    },
    { room },
  );
});
