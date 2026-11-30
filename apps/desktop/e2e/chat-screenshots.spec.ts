import { expect, test, type Page } from "@playwright/test";
import { sendCliRequest } from "@dohc/cli/client";
import { CLI_PROTOCOL_VERSION } from "@dohc/cli/protocol";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { activityPin } from "../src/testPins";
import { desktopRoot, launchDesktopApp } from "./helpers/desktopApp";
import { installFakeAgentTools, seedNova } from "./helpers/agentTools";
import { waitForVisibleAnimations } from "./helpers/animations";
import { waitForCliEndpoint } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedWorkspaceManifest,
  trustOpenWorkspace,
  type TempWorkspace,
} from "./helpers/workspace";

// Screenshot harness (@ui-audit) for a Group's chat surfaces: an empty Group,
// its feed with a poll and an agent's post, a long thread, a poll's thread,
// and a Group with a long name. Light and dark. Not a regression test; it
// runs only when a shot directory is set.
const SHOT_DIR = process.env.UI_AUDIT_SHOT_DIR ?? "";
test.skip(SHOT_DIR === "", "set UI_AUDIT_SHOT_DIR to capture chat screenshots");

const GROUP = "kyoto-trip";
const LONG_GROUP = "arashiyama-bamboo-grove-tea-ceremony-and-ryokan-logistics-for-everyone";
const fakeRunner = resolve(desktopRoot, "e2e/fixtures/fakeChatRunner.mjs");

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.evaluate(async (value) => {
    document.documentElement.setAttribute("data-theme", value);
    void getComputedStyle(document.body).backgroundColor;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, theme);
  await waitForVisibleAnimations(page);
}

async function shoot(page: Page, name: string): Promise<void> {
  await page.mouse.move(0, 0);
  for (const theme of ["light", "dark"] as const) {
    await setTheme(page, theme);
    await page.screenshot({ path: join(SHOT_DIR, `chat-${name}-${theme}.png`) });
  }
  await setTheme(page, "light");
}

type Say = { actor: "human" | "agent"; body: string; options?: string[] };

async function post(temp: TempWorkspace, group: string, say: Say) {
  return sendCliRequest<"post">(
    {
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "post",
      args: {
        cwd: temp.rootPath,
        actor: say.actor,
        group,
        body: say.body,
        attachments: [],
        needsDecision: say.options !== undefined,
        ...(say.options ? { options: say.options } : {}),
      },
    },
    { stateDir: temp.homeDir },
  );
}

async function reply(temp: TempWorkspace, thread: string, say: Say) {
  return sendCliRequest<"reply">(
    {
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "reply",
      args: {
        cwd: temp.rootPath,
        actor: say.actor,
        thread,
        body: say.body,
        attachments: [],
        needsDecision: false,
      },
    },
    { stateDir: temp.homeDir },
  );
}

async function threadId(temp: TempWorkspace, title: string): Promise<string> {
  const result = await sendCliRequest<"threads">(
    {
      protocolVersion: CLI_PROTOCOL_VERSION,
      verb: "threads",
      args: { cwd: temp.rootPath, actor: "human", group: GROUP },
    },
    { stateDir: temp.homeDir },
  );
  const thread = result.threads.find((item) => item.title.startsWith(title));
  if (!thread) throw new Error(`Expected the thread "${title}".`);
  return thread.id;
}

async function newGroup(page: Page, name: string): Promise<void> {
  await page.getByTestId("chats-new-channel").click();
  await page.getByTestId("chats-new-channel-name").fill(name);
  await page.getByTestId("chats-new-channel-type-posts").click();
  await page.getByTestId("chats-new-channel-name").press("Enter");
  await expect(page.locator("main").getByTestId("chats-channel-title")).toHaveText(name);
}

const DAY_PLAN = [
  "Kyoto day plan",
  "I put the day plan in the Itinerary Collection. Can someone check the Uji day? I think the tea ceremony clashes with Byodo-in.",
].join("\n");
const TRAIN_TIMES =
  "Checked train times for 27 March. The 9:12 Nara line from Kyoto gets you to Uji by 9:30, so the tea ceremony at 10:00 and Byodo-in after lunch both fit. Updated 2 records in Itinerary.";
const RYOKAN = [
  "Ryokan nights",
  "Two or three nights in Arashiyama? The deposit is due Friday.",
].join("\n");
const COMMENTS: Say[] = [
  { actor: "human", body: "Good catch. I moved Byodo-in to the afternoon." },
  { actor: "agent", body: "Updated Byodo-in in Itinerary to 27 March, 14:00." },
  { actor: "human", body: "Does the 14:00 slot still leave time for the matcha shop?" },
  {
    actor: "agent",
    body: "Yes. Byodo-in takes about 90 minutes, and the shop on the river closes at 17:30. The walk between them is 10 minutes.",
  },
  { actor: "human", body: "Great. Who books the tea ceremony?" },
  { actor: "human", body: "I can, if someone sends me everyone's arrival times." },
  {
    actor: "agent",
    body: "Arrival times are in Itinerary under 25 March. Ana lands last, at 16:40.",
  },
  { actor: "human", body: "Then the tea ceremony can't be on the 25th." },
  { actor: "human", body: "Agreed, keep it on the 27th." },
  {
    actor: "agent",
    body: "Kept the tea ceremony on 27 March at 10:00. Nothing else in Itinerary moved.",
  },
  { actor: "human", body: "Thanks, that works for me." },
  { actor: "human", body: "Booking it tonight." },
];

test("@ui-audit chat surfaces: empty group, feed, threads, and a long name", async () => {
  test.setTimeout(240_000);
  await mkdir(SHOT_DIR, { recursive: true });
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    await seedWorkspaceManifest(temp, "chat-screens");
    await seedNova(temp, `node "${fakeRunner.replaceAll('"', '\\"')}"`);
    desktop = await launchDesktopApp({ workspace: temp, env: await installFakeAgentTools(temp) });
    const page = desktop.page;
    const main = page.locator("main");
    await openWorkspaceFromFirstRun(page, temp);
    await trustOpenWorkspace(desktop);
    await page.getByTestId(activityPin("chats")).click();
    await expect(page.getByTestId("chats-view")).toBeVisible();

    await newGroup(page, GROUP);
    await expect(main.getByTestId("chats-channel-empty")).toBeVisible();
    await shoot(page, "group-empty");

    await waitForCliEndpoint(temp.homeDir);
    await post(temp, GROUP, { actor: "human", body: DAY_PLAN });
    await post(temp, GROUP, { actor: "agent", body: TRAIN_TIMES });
    await post(temp, GROUP, {
      actor: "human",
      body: RYOKAN,
      options: ["Two nights", "Three nights"],
    });
    const cards = main.getByTestId("chats-post-card");
    await expect(cards).toHaveCount(3);
    await shoot(page, "group");

    const dayPlan = await threadId(temp, "Kyoto day plan");
    for (const comment of COMMENTS) await reply(temp, dayPlan, comment);
    await cards.filter({ hasText: "Kyoto day plan" }).click();
    await expect(main.getByTestId("chats-thread-view")).toBeVisible();
    await expect(main.getByText("Booking it tonight.")).toBeVisible();
    await shoot(page, "thread-long");

    await main.getByTestId("chats-thread-back").click();
    await cards.filter({ hasText: "Ryokan nights" }).click();
    await expect(main.getByTestId("chats-thread-view")).toBeVisible();
    await shoot(page, "thread-poll");

    await main.getByTestId("chats-thread-back").click();
    await cards.filter({ hasText: "Checked train times" }).click();
    await expect(main.getByTestId("chats-thread-view")).toBeVisible();
    await shoot(page, "agent-post");

    await newGroup(page, LONG_GROUP);
    await shoot(page, "long-name");
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
