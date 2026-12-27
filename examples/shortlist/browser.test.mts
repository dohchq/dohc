import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createDevSources } from "../../apps/desktop/src/dev/devSources.ts";
import { openStagedExample } from "../../apps/desktop/src/testing/stagedExample.ts";
import { createLocalAppLaunchHost } from "../../apps/desktop/src/workspaces/localAppLaunch.ts";
import { datasetId } from "./list/dataset.json";

it.runIf(process.env.SHORTLIST_RENDER === "1")(
  "runs both compiled apps against one local Collection",
  async () => {
    const { chromium } = await import("@playwright/test");
    const { host, staged } = await openStagedExample({
      name: "shortlist",
      personId: "host",
      capacityBytes: 8 * 1024 * 1024,
      lookupApproved: true,
    });
    const { signal } = new AbortController();
    async function approve(folder: string) {
      const appRoot = "shortlist/" + folder;
      const { adapter } = createDevSources({ root: resolve(import.meta.dirname, ".."), appRoot });
      const { stageId, reviewDigest } = await staged.stage({
        appRoot,
        deferredWrites: [],
        adapter,
        signal,
      });
      return staged.approve({ stageId, reviewDigest, signal, fromWindow: true });
    }
    const owner = await approve("host");
    const invite = await approve("guest");
    const revision = host.approvedArtifacts(datasetId).revision;
    const table = (op: string, input = {}) =>
      host.invoke({
        datasetId,
        revision: revision.revision,
        revisionSha256: revision.revisionSha256,
        operationId: revision.definition.operations.find((o) => o.name === op)!.operationId,
        input,
        idempotencyKey: randomUUID(),
      });
    const out = resolve(import.meta.dirname, "../../.agent-artifacts/shortlist");
    await mkdir(out, { recursive: true });
    const browser = await chromium.launch();
    let holdPlan: Promise<void> | undefined;
    const launcher = await createLocalAppLaunchHost({
      backend: {
        ...host.apps,
        async request(...args) {
          if (args[0] === owner.publicationId && args[1] === "query" && holdPlan) await holdPlan;
          return host.apps.request(...args);
        },
      },
      lifetime: signal,
      isolated: true,
    });
    const errors: string[] = [];
    try {
      async function open(id: string, width: number, height: number) {
        const page = await browser.newPage({ viewport: { width, height } });
        page.setDefaultTimeout(8000);
        page.on("pageerror", (e) => errors.push(e.message));
        await page.goto(await launcher.launch(id, signal));
        const frame = page.frameLocator("iframe").first();
        return {
          frame,
          page,
          click: (name: string) => frame.getByRole("button", { name, exact: true }).click(),
          see: (name: string) => frame.getByText(name, { exact: true }).first().waitFor(),
          async shot(name: string) {
            expect(await frame.locator("body").evaluate((b) => b.scrollWidth <= innerWidth)).toBe(
              true,
            );
            await page.screenshot({ path: join(out, name + ".png") });
          },
        };
      }
      const a = await open(owner.publicationId, 930, 665);
      await a.see("Private draft");
      await a.shot("host-draft");
      await a.click("Start blank");
      await a.frame.getByLabel("Plan title").fill("Dinner?");
      await a.frame.getByLabel("Option 1", { exact: true }).fill("Pizza");
      await a.frame.getByLabel("Option 2", { exact: true }).fill("Tacos");
      await a.click("Discard edits");
      await a.page.setViewportSize({ width: 390, height: 780 });
      await a.shot("host-narrow");
      await a.page.setViewportSize({ width: 930, height: 730 });
      const b = await open(invite.publicationId, 390, 844);
      await b.see("No open ballot yet");
      const other = await open(owner.publicationId, 390, 780);
      const recovery = other.frame.getByLabel("Unsaved edits");
      await other.frame.getByLabel("Plan title").fill("Afternoon plans");
      await other.frame.getByLabel("Details 2").fill("Bring an umbrella");
      await other.frame.getByLabel("Include option 2").uncheck();
      await other.frame.getByLabel("Private follow-up").fill("Call Aya privately");
      await a.click("Open ballot");
      await a.see("Voting open");
      await other.click("Refresh");
      expect(await recovery.inputValue()).toContain("Afternoon plans");
      expect(await recovery.inputValue()).toContain("Bring an umbrella");
      expect(await recovery.inputValue()).toContain("Private · Nishiki Market");
      expect(await recovery.inputValue()).toContain("Call Aya privately");
      expect(await recovery.isEditable()).toBe(false);
      expect(await other.frame.getByText("Open ballot").count()).toBe(0);
      await other.shot("recover-draft");
      await other.click("Select all");
      expect(
        await recovery.evaluate((el: HTMLTextAreaElement) =>
          el.value.slice(el.selectionStart, el.selectionEnd),
        ),
      ).toBe(await recovery.inputValue());
      await other.click("Discard edits");
      await other.see("Voting open");
      await other.click("Add my vote");
      await other.frame.getByLabel("Vote on Nishiki Market").selectOption("love");
      await b.click("Refresh");
      await b.see("Rate each idea");
      await b.shot("phone");
      await b.page.setViewportSize({ width: 1120, height: 800 });
      await b.shot("wide");
      await a.click("Add my vote");
      const hostVotes = a.frame.getByRole("combobox");
      for (const [i, v] of ["love", "yes", "yes"].entries()) await hostVotes.nth(i).selectOption(v);
      await a.click("Save my vote");
      await a.see("One vote so far");
      await other.click("Refresh");
      expect(await recovery.inputValue()).toContain("Nishiki Market");
      expect(await recovery.inputValue()).toContain("Love it");
      await other.click("Discard edits");
      await other.click("Change my vote");
      await other.frame.getByLabel("Vote on Nishiki Market").selectOption("no");
      const vote = (index: number, name: string) =>
        b.frame.getByRole("group").nth(index).getByRole("button", { name }).click();
      await vote(0, "Can’t");
      await vote(1, "Works");
      await vote(2, "Love it");
      await b.frame.getByLabel("Your name").fill("Mika");
      await b.frame.getByLabel("Note").fill("I need to be back by four");
      await b.shot("rated");
      await b.page.setViewportSize({ width: 320, height: 640 });
      await b.shot("small");
      await b.click("Send my picks");
      await b.see("Thanks, Mika!");
      await b.click("Change my reply");
      await vote(1, "Love it");
      await b.click("Update my reply");
      await b.see("Thanks, Mika!");
      await a.click("Refresh");
      await a.see("2 tied for best fit");
      await other.click("Refresh");
      await other.see("2 tied for best fit");
      expect(await other.frame.getByLabel("Vote on Nishiki Market").inputValue()).toBe("no");
      await a.shot("agreement");
      await a.click("Close ballot");
      await a.see("Voting closed");
      await other.click("Refresh");
      expect(await recovery.inputValue()).toContain("Can’t");
      await other.click("Discard edits");
      await other.frame.getByLabel("Final choice").selectOption("Nishiki Market");
      await other.frame.getByLabel("Message for friends").fill("Meet at the west gate");
      await b.click("Refresh");
      await b.see("Voting’s closed");
      await a.frame.getByLabel("Final choice").selectOption("Nishiki Market");
      await a.frame.getByLabel("Message for friends").fill("East entrance at 2 pm. Bring cash!");
      await a.click("Show decision to guests");
      await a.see("Ready to go");
      await other.click("Refresh");
      expect(await recovery.inputValue()).toContain("Meet at the west gate");
      expect(await recovery.inputValue()).toContain("Nishiki Market");
      await other.shot("recover-decision");
      await a.shot("host-decision");
      await b.page.setViewportSize({ width: 390, height: 844 });
      await b.click("Refresh");
      await b.see("East entrance at 2 pm. Bring cash!");
      await b.shot("decision");
      const { rows } = (await table("decisions")).result as {
        rows: { id: number; version: number; values: Record<string, unknown> }[];
      };
      expect(rows).toHaveLength(1);
      expect(Object.values(rows[0].values)).toContain("Nishiki Market");
      const field = revision.definition.tables[0].fields.find((f) => f.sqlColumn === "follow_up")!;
      await table("editFollowUp", {
        id: rows[0].id,
        expectedVersion: rows[0].version,
        values: { [field.fieldId]: "Check the bus home" },
      });
      await a.click("Refresh");
      await a.see("Check the bus home");
      await a.click("Start blank");
      await a.see("Private draft");
      await other.click("Refresh");
      await other.see("A new round has started.");
      expect(await recovery.inputValue()).toContain("Meet at the west gate");
      await other.click("Discard edits");
      await other.see("Private draft");
      expect(await other.frame.getByLabel("Plan title").inputValue()).toBe("");
      await a.frame.getByLabel("Plan title").fill("Dinner?");
      await a.frame.getByLabel("Option 1", { exact: true }).fill("Pizza");
      await a.frame.getByLabel("Option 2", { exact: true }).fill("Tacos");
      // A save can finish before the refreshed plan arrives. Never edit the old draft then.
      const saved = Promise.withResolvers<void>();
      holdPlan = saved.promise;
      try {
        await a.click("Save draft");
        await a.frame.getByText("Saved privately.").waitFor();
        expect(await a.frame.getByLabel("Plan title").isEditable()).toBe(false);
      } finally {
        holdPlan = undefined;
        saved.resolve();
      }
      await a.frame.getByLabel("Plan title").fill("Dinner tomorrow?");
      expect(await a.frame.getByLabel("Option 1", { exact: true }).inputValue()).toBe("Pizza");
      await a.click("Discard edits");
      expect(await a.frame.getByLabel("Plan title").inputValue()).toBe("Dinner?");
      await a.click("Open ballot");
      await a.see("Voting open");
      await b.click("Refresh");
      await b.see("Pizza");
      await b.see("Tacos");
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await launcher.close();
    }
  },
  60000,
);
