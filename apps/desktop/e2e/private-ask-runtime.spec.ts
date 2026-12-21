import { test, expect } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { DEFAULT_USER_SETTINGS } from "../src/settings/userSettings";
import { USER_SETTINGS_FILE } from "../src/settings/userSettingsStore";
import { installFakeAgentTools } from "./helpers/agentTools";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createCanvasList,
  createTempWorkspace,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  waitForWorkspaceReady,
} from "./helpers/workspace";

type ApiWindow = { dohcDesktop: DohcDesktopBridge };

test("@private-ask-runtime a fresh personal agent can act on the selected canvas without posting", async () => {
  test.setTimeout(150_000);
  const workspace = await createTempWorkspace();
  const workspaceId = "private-ask-home";
  let desktop: LaunchedDesktopApp | null = null;
  try {
    await seedWorkspaceManifest(workspace, workspaceId);
    await seedWorkspaceRegistry(workspace, [{ workspaceId, rootPath: workspace.rootPath }]);
    const env = await installFakeAgentTools(workspace);
    const agent = (tool: string) => ({
      name: tool,
      hue: "olive",
      enabled: true,
      changesFiles: true,
      timeoutMinutes: 5,
      launch: {
        tool,
        executable: join(
          workspace.baseDir,
          "agent tools",
          tool + (process.platform === "win32" ? ".cmd" : ""),
        ),
      },
    });
    await writeFile(
      join(workspace.homeDir, USER_SETTINGS_FILE),
      JSON.stringify({
        ...DEFAULT_USER_SETTINGS,
        agents: { default: agent("claude"), second: agent("codex") },
      }),
    );
    desktop = await launchDesktopApp({
      workspace,
      env: {
        ...env,
        CODEX_HOME: join(workspace.baseDir, "codex-home"),
        CLAUDE_CONFIG_DIR: join(workspace.baseDir, "claude-home"),
      },
    });
    const { page } = desktop;
    await waitForWorkspaceReady(page);
    await createCanvas(page);
    const canvasFolder =
      "canvas-" + (await page.locator("[data-current-canvas]").getAttribute("data-current-canvas"));
    await page.addLocatorHandler(
      page.getByRole("button", { name: "Use this computer", exact: true }),
      (button) => button.click(),
      { times: 1 },
    );
    const list = await createCanvasList(page, "Stock");
    const payload = { workspaceId, canvasFolder };
    const moments = () =>
      page.evaluate(async ({ workspaceId, canvasFolder }) => {
        const api = (window as unknown as ApiWindow).dohcDesktop;
        const history = await api.listHistory({ workspaceId, pathPrefix: canvasFolder, limit: 50 });
        return history.status === "ready"
          ? history.entries.flatMap((e) =>
              e.kind === "file" && !e.moment.protected ? [e.moment.id] : [],
            )
          : [];
      }, payload);
    await expect.poll(moments).not.toHaveLength(0);
    const source = { ...payload, origin: { kind: "history" as const, momentIds: await moments() } };
    const ask = (agentId: string, question: string, allowEdits = false) =>
      page.evaluate(
        async ({ source, agentId, question, allowEdits }) => {
          const api = (window as unknown as ApiWindow).dohcDesktop;
          const draft = await api.preparePrivateAsk(source);
          if (!draft.evidence.startsWith("> ")) throw Error("Missing quote");
          if (
            !draft.work.some(
              (item) => item.kind === "list" && item.name === "Stock" && item.canEdit,
            )
          )
            throw Error("The agent cannot see Stock in the work preview");
          if (allowEdits && !draft.canEdit) throw Error("The list has no editable operations");
          return (
            await api.askPrivately({
              ...source,
              agentId,
              question,
              allowEdits,
              revision: draft.revision,
              requestId: crypto.randomUUID(),
            })
          ).answer;
        },
        { source, agentId, question, allowEdits },
      );
    expect(await ask("default", "What changed?")).toBe("Private answer from claude");
    expect(await ask("second", "What changed?")).toBe("Private answer from codex");
    const datasetPath = await page.evaluate(async (workspaceId) => {
      const api = (window as unknown as ApiWindow).dohcDesktop;
      const result = (await api.dataset({ workspaceId, action: "list" })) as {
        datasets: { datasetPath: string }[];
      };
      return result.datasets[0]!.datasetPath;
    }, workspaceId);
    const call = async (request: Record<string, unknown>, allowEdits = false) =>
      JSON.parse(
        await ask(
          "default",
          "Ask MCP " +
            JSON.stringify({
              name: "dohc_dataset",
              arguments: { request: { datasetPath, ...request } },
            }),
          allowEdits,
        ),
      );
    const readOnly = await call({ action: "describe" });
    expect(readOnly.dataset.operations.length).toBeGreaterThan(0);
    expect(readOnly.dataset.operations.every((op: { readOnly: boolean }) => op.readOnly)).toBe(
      true,
    );
    const { dataset } = await call({ action: "describe" }, true);
    expect(dataset.operations.some((op: { access: string }) => op.access === "owner")).toBe(false);
    const field = dataset.tables[0].fields.find((f: { name: string }) => f.name === "Name").fieldId;
    const create = {
      action: "invoke",
      revision: dataset.revision,
      revisionSha256: dataset.revisionSha256,
      operationId: dataset.operations.find((op: { kind: string }) => op.kind === "create")
        .operationId,
      input: { values: { [field]: "Lanterns" } },
      idempotencyKey: "private-ask-lanterns",
    };
    await expect(call(create)).rejects.toThrow("no private answer");
    await expect(list).not.toContainText("Lanterns");
    await call(create, true);
    await expect(list).toContainText("Lanterns");
    await expect(page.getByTestId("chats-lane-message")).toHaveCount(0);
  } finally {
    await cleanupDesktopWorkspace(desktop, workspace);
  }
});
