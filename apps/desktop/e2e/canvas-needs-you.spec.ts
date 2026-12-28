import { setupShop, connectShop, shippingQuestion } from "./helpers/shopThreads";
import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startFakeT3Code } from "../src/testing/fakeT3Code";
import { seedRunnerSettings, openAgentRoom } from "./helpers/agentTools";
import { waitForVisibleAnimations } from "./helpers/animations";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
} from "./helpers/workspace";

test("questions from a Room and a T3 Code thread are answered one after another from another canvas", async () => {
  test.skip(process.platform !== "win32", "Uses the Windows test profile’s encrypted storage.");
  test.setTimeout(180_000);
  const workspace = await createTempWorkspace();
  const t3 = await startFakeT3Code();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedRunnerSettings(workspace, "ask", { timeoutMinutes: 5, preferredName: null });
    await setupShop(workspace, t3);
    const askShipping = shippingQuestion(t3, "waiting");
    desktop = await launchDesktopApp({ workspace });
    let page = desktop.page;
    // Record even effects that finish before the next assertion. Leave the animations running.
    const watchAnswers = () =>
      page.evaluateHandle(() => {
        const marks: string[] = [];
        const animate = Element.prototype.animate;
        Element.prototype.animate = function (...args) {
          if (this.matches(".cv-needs-badge b")) marks.push("arrival");
          if (this.matches(".cv-needs")) marks.push("open");
          if (this.matches(".cv-needs [aria-pressed=true] span")) marks.push("choice");
          if (this.matches(".cv-answer-flight")) marks.push("sent");
          if (this.matches("[data-cv-tab] [data-swatch]"))
            marks.push(this.parentElement!.dataset.cvTab!);
          return animate.apply(this, args);
        };
        return marks;
      });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await openWorkspaceFromFirstRun(page, workspace);
    await connectShop(workspace, t3, desktop.app);
    const shoot = async (name: string) => {
      const dir = process.env.UI_AUDIT_SHOT_DIR;
      if (!dir) return;
      await mkdir(dir, { recursive: true });
      for (const theme of ["light", "dark"]) {
        await page.evaluate(
          (value) => document.documentElement.setAttribute("data-theme", value),
          theme,
        );
        await waitForVisibleAnimations(page);
        await page.screenshot({ path: join(dir, `${name}-${theme}.png`) });
      }
    };

    // One canvas has a Room with an agent, another a linked thread. The person works on a third.
    await openAgentRoom(page);
    const ask = page.getByTestId("chats-lane-composer");
    await ask.fill("plan the release");
    // A Room that was only just made may not take the first Enter. The words stay until one does.
    await expect(async () => {
      if (await ask.inputValue()) await ask.press("Enter");
      await expect(ask).toHaveValue("", { timeout: 2_000 });
    }).toPass({ timeout: 20_000 });
    const count = page.getByTestId("needs-you-count");
    await expect(count).toHaveAccessibleName("1 question needs you", { timeout: 30_000 });
    await page.getByRole("button", { name: "New canvas", exact: true }).click();
    const current = page.locator("[data-current-canvas]");
    await current.getByRole("button", { name: "Link thread", exact: true }).click();
    await page.getByTestId("t3-code-thread").filter({ hasText: "Review the launch" }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Link thread", exact: true })
      .click();
    await expect(page.getByLabel("Message Review the launch")).toBeVisible();
    await createCanvas(page);
    const here = (await current.getAttribute("data-current-canvas"))!;
    const composer = current.getByTestId("chats-lane-composer");
    await composer.fill("Half a thought");
    const motion = await watchAnswers();
    askShipping();
    await expect(count).toHaveAccessibleName("2 questions need you", { timeout: 30_000 });
    // Nothing opened and nothing took the keyboard.
    await expect(composer).toBeFocused();
    await expect(page.getByTestId("needs-you")).toHaveCount(0);
    expect(await motion.jsonValue()).toEqual(["arrival"]);
    await shoot("needs-you-count");

    // The total sits on the switcher. Each canvas has its own entry into the same questions.
    const badges = page.getByTestId("canvas-needs-you");
    await expect(badges).toHaveText(["1", "1"]);
    await expect(count).toHaveText("2");
    const panel = page.getByTestId("needs-you");
    await page.getByRole("button", { name: "Focus mode", exact: true }).click();
    await page.mouse.move(80, 100);
    await expect(count).toHaveCSS("opacity", "1");
    await expect(count).toHaveCSS("pointer-events", "auto");
    await count.click();
    await expect(panel.getByTestId("needs-you-question")).toHaveText("Which day do we ship?");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Focus mode", exact: true }).click();
    const tabs = page.getByRole("navigation", { name: "Open canvases" }).locator("[data-cv-tab]");
    await badges.last().click();
    await expect(panel).toHaveCount(0);
    const answer = current.getByTestId("agent-thread-answer-dialog");
    await expect(answer.getByText("Which country?")).toBeVisible();
    await expect(answer).not.toHaveAttribute("role", "dialog");
    await answer.getByRole("textbox").fill("Singapore");

    // A normal tab switch preserves the camera. An edge arrow goes to the
    // waiting Room, and the badge brings the same message back by keyboard.
    await tabs.first().click();
    const pin = current.locator(".cv-question-pin");
    await expect(pin).toBeInViewport();
    const box = (await current.locator(".cv-stage").boundingBox())!;
    await page.mouse.move(box.x + 32, box.y + 105);
    await page.mouse.wheel(box.width * 2, 0);
    const arrow = current.getByRole("button", { name: /Go to Room · left/u });
    await expect(arrow).toBeInViewport();
    await expect(pin).not.toBeInViewport();
    await tabs.last().click();
    await expect(composer).toHaveValue("Half a thought");
    await tabs.first().click();
    await expect(arrow).toBeInViewport();
    await arrow.click();
    await expect(pin).toBeInViewport();
    await expect(arrow).toBeHidden();
    await expect(current.locator("[data-message-id]:focus")).toContainText("Which day do we ship?");
    await tabs.last().click();
    await badges.first().press("Enter");
    await expect(current.locator("[data-message-id]:focus")).toContainText("Which day do we ship?");
    await expect(panel).toHaveCount(0);
    await expect(count).toHaveText("2");
    await tabs.last().click();
    await expect(composer).toHaveValue("Half a thought");
    await page.getByRole("button", { name: "All canvases", exact: true }).click();
    await expect(page.locator(".cv-all")).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await count.click();
    let list = page.getByTestId("needs-you");
    await expect(list.getByTestId("needs-you-question")).toHaveText("Which day do we ship?");
    await shoot("needs-you-room");
    // By keyboard: a number, then Enter, sends that choice. The next question takes the typing.
    await expect(list.getByRole("button", { name: "Friday" })).toBeFocused();
    expect(await motion.jsonValue()).not.toContain("sent");
    await motion.evaluate((marks) => marks.splice(0));
    await page.keyboard.press("1");
    await page.keyboard.press("Enter");
    await expect(list.getByText("Which country?")).toBeVisible();
    await expect(badges).toHaveText(["1"]);
    await expect(count).toHaveText("1");
    await expect(list.getByRole("textbox")).toHaveValue("Singapore");
    await expect(list.getByRole("textbox")).toBeFocused();
    await list.getByRole("textbox").fill("Singapore, then");
    const room = await tabs.first().getAttribute("data-cv-tab");
    await expect.poll(() => motion.jsonValue()).toEqual(["choice", "sent", room]);
    await expect(page.locator(".cv-answer-flight")).toHaveCount(0);
    await shoot("needs-you-thread");
    await expect(current).toHaveAttribute("data-current-canvas", here);

    // The Room's agent took the first answer and went on. Looking there keeps the list and what was typed.
    await tabs.first().click();
    await expect(current.getByText("going with Friday")).toBeVisible();
    await expect(list.getByRole("textbox")).toHaveValue("Singapore, then");
    await tabs.last().click();
    await expect(current).toHaveAttribute("data-current-canvas", here);

    // The answer begun is still there after a restart.
    await desktop.close();
    desktop = null;
    desktop = await launchDesktopApp({ workspace });
    page = desktop.page;
    await page.emulateMedia({ reducedMotion: "reduce" });
    const still = await watchAnswers();
    await page.getByTestId("needs-you-count").click({ timeout: 30_000 });
    list = page.getByTestId("needs-you");
    await expect(list.getByRole("textbox")).toHaveValue("Singapore, then");
    await list.getByRole("textbox").fill("Singapore");
    await list.getByRole("button", { name: "Answer", exact: true }).click();
    await expect(list.getByText("All clear")).toBeVisible();
    await expect(list.getByTestId("needs-you-sent")).toHaveText(/^Sent to .+: Singapore$/u);
    expect(await still.jsonValue()).toEqual([]);
    await shoot("needs-you-clear");
    expect(t3.calls.find((call) => call.args.action === "respond")?.args).toMatchObject({
      threadId: "design",
      requestId: "shipping",
      answers: { where: "Singapore" },
    });
    // The count leaves without moving a tab from under the pointer.
    const row = page.getByRole("navigation", { name: "Open canvases" });
    const tabsAt = await row.boundingBox();
    await list.getByRole("button", { name: "Close" }).click();
    await expect(page.getByTestId("needs-you-count")).toHaveCount(0);
    expect(await row.boundingBox()).toEqual(tabsAt);
    await expect(page.locator("[data-current-canvas]")).toHaveAttribute(
      "data-current-canvas",
      here,
    );
  } finally {
    await t3.close();
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
