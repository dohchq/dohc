import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { sendCliRequest } from "@dohc/cli/client";
import { CLI_PROTOCOL_VERSION } from "@dohc/cli/protocol";
import { resolve } from "node:path";
import { editorTabTestId } from "../src/testPins";
import { seedNova } from "./helpers/agentTools";
import { desktopRoot, launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerAppRow,
  openExplorerView,
  openWorkspaceFromFirstRun,
  trustOpenWorkspace,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
  type TempWorkspace,
} from "./helpers/workspace";

const fakeRunner = resolve(desktopRoot, "e2e/fixtures/fakeChatRunner.mjs");
const ASK = "Tock asks: is the lamp lit?";
const REPORT = "done: checked the exports";

// The app asks through its channel on a press: with no text, with a message, and to open a file from its folder.
const main = `
document.body.innerHTML = '<button id="ask">Ask Tock</button> <button id="send">Send Tock</button> <button id="file">Open notes</button> <button id="outside">Open outside</button> <output id="out"></output>';
let port;
addEventListener('message', (event) => {
  if (event.data?.kind !== 'dohc-app-channel' || !event.ports[0]) return;
  port = event.ports[0];
  port.onmessage = (reply) => { document.getElementById('out').textContent = String(reply.data.value); };
});
let next = 0;
const send = (body) => port.postMessage({ id: String(++next), ...body });
document.getElementById('ask').addEventListener('click', () => send({ op: 'host.askAgent' }));
document.getElementById('send').addEventListener('click', () => send({ op: 'host.askAgent', text: ${JSON.stringify(ASK)} }));
document.getElementById('file').addEventListener('click', () => send({ op: 'host.openFile', path: 'notes.md' }));
document.getElementById('outside').addEventListener('click', () => send({ op: 'host.openFile', path: '../secret.md' }));
`;

async function guestId(app: ElectronApplication): Promise<number> {
  let id: number | undefined;
  await expect
    .poll(async () => {
      id = await app.evaluate(
        ({ webContents }) =>
          webContents
            .getAllWebContents()
            .find(
              (contents) =>
                contents.getType() === "webview" &&
                /^http:\/\/127\.0\.0\.1:\d+\/bootstrap(?:#|$)/.test(contents.getURL()),
            )?.id,
      );
      return id;
    })
    .toBeDefined();
  return id!;
}

function inFrame(app: ElectronApplication, id: number, script: string, child = true) {
  return app.evaluate(
    async ({ webContents }, input) => {
      const contents = webContents.fromId(input.id);
      if (!contents) throw Error("App guest disappeared.");
      const frame = input.child
        ? contents.mainFrame.framesInSubtree.find((frame) => frame.url === "about:srcdoc")
        : contents.mainFrame;
      if (!frame) throw Error("App frame has not loaded.");
      return frame.executeJavaScript(input.script, true);
    },
    { id, script, child },
  );
}

// A real click, routed from dohc's window into the app, so main sees the press.
async function pressApp(page: Page, app: ElectronApplication, id: number, selector: string) {
  const view = (await page.getByTestId("app-view-webview").boundingBox())!;
  const [frameX, frameY] = (await inFrame(
    app,
    id,
    "(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return [r.left, r.top]; })()",
    false,
  )) as [number, number];
  const [x, y] = (await inFrame(
    app,
    id,
    `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`,
  )) as [number, number];
  await page.mouse.click(view.x + frameX + x, view.y + frameY + y);
}

function writeIsland(workspace: TempWorkspace) {
  return writeWorkspaceFiles(workspace, [
    {
      path: "island/app.publish.json",
      contents: JSON.stringify({
        entryPath: "main.ts",
        inputs: ["main.ts"],
        packageMap: {},
        agent: true,
      }),
    },
    { path: "island/main.ts", contents: main },
    { path: "island/notes.md", contents: "# Day 1\n" },
    { path: "secret.md", contents: "# Not the app's\n" },
  ]);
}

// Approves the island in the window and waits for its buttons. `answer` reads the app's last reply.
async function approveIsland(page: Page, electronApp: ElectronApplication) {
  await openExplorerView(page);
  await explorerAppRow(page, "island").click();
  await page
    .getByTestId("site-preview-page")
    .getByRole("button", { name: "Review and open app", exact: true })
    .click();
  const dialog = page.getByTestId("app-publication-dialog");
  await expect(dialog.getByTestId("app-access-agent")).toContainText(
    "Can send your agent a message that this app writes, when you press its buttons.",
  );
  await dialog.getByTestId("app-publication-approve").click();
  await expect(dialog).toBeHidden();

  const id = await guestId(electronApp);
  // The guest can start before the app's frame loads, and expect.poll fails at once on a throw.
  await expect
    .poll(() =>
      inFrame(electronApp, id, "Boolean(document.getElementById('ask'))").catch(() => false),
    )
    .toBe(true);
  return {
    id,
    answer: () => inFrame(electronApp, id, "document.getElementById('out').textContent"),
  };
}

test("@app-ask-agent the window approves an app that messages the agent, and its press opens Add agent or a file beside it", async () => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeIsland(workspace);
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await waitForWorkspaceFile(page, workspaceId, "island/app.publish.json");

    const agent = sendCliRequest(
      {
        protocolVersion: CLI_PROTOCOL_VERSION,
        verb: "appPublication",
        args: {
          cwd: workspace.rootPath,
          actor: "agent",
          request: { action: "prepareLocal", workspaceId, appRoot: "island" },
        },
      },
      { stateDir: workspace.homeDir },
    );
    await expect(agent).rejects.toThrow("Approve it in the dohc window");
    const { id, answer } = await approveIsland(page, electronApp);

    // No agent is set up, so the press opens Add agent in Settings.
    await pressApp(page, electronApp, id, "#ask");
    await expect(page.getByTestId("agent-add-sheet")).toBeVisible();
    await expect.poll(answer).toBe("setup");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");

    // A path out of the folder opens nothing, and doesn't keep the next press waiting.
    await pressApp(page, electronApp, id, "#outside");
    await expect.poll(answer).toBe("false");
    await expect(page.getByTestId(editorTabTestId("secret.md"))).toHaveCount(0);
    await pressApp(page, electronApp, id, "#file");
    await expect.poll(answer).toBe("true");
    await expect(page.getByTestId(editorTabTestId("island/notes.md"))).toBeVisible();
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});

test("@app-ask-agent an app's press sends its message to the agent, which wakes and answers in the chat beside the app", async () => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await writeIsland(workspace);
    await seedNova(workspace, `node "${fakeRunner.replaceAll('"', '\\"')}" report`);
    desktop = await launchDesktopApp({ workspace });
    const { page, app: electronApp } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, workspace);
    await trustOpenWorkspace(desktop);
    await waitForWorkspaceFile(page, workspaceId, "island/app.publish.json");
    const { id, answer } = await approveIsland(page, electronApp);

    await pressApp(page, electronApp, id, "#send");
    await expect.poll(answer).toBe("sent");
    // Nova's chat opens beside the app, with the message under the app's name, not yours.
    const messages = page.getByTestId("chats-lane-message");
    await expect(
      messages.filter({ hasText: ASK }).getByTestId("chats-lane-message-author"),
    ).toHaveText("island");
    // The fake agent answers only when dohc wakes it with the app's message.
    await expect(messages.filter({ hasText: REPORT })).toHaveCount(1);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
