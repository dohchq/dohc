import { expect, test, type Locator } from "@playwright/test";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { LINK_REFUSALS } from "@dohc/security-contract/link-refusal";
import { editorTabTestId, settingsNavPin } from "../src/testPins";
import { siteTabPath } from "../src/renderer/workbench/workbenchState";
import { createRecord, fieldCells } from "./helpers/dataCollection";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint } from "./helpers/dohcCli";
import { relayJson } from "./helpers/relayPeer";
import {
  copyAppLink,
  openAppLink,
  sharedDatasetViewerOrigin,
  startSharedDatasetBrowser,
} from "./helpers/sharedDatasetBrowser";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openSettings,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
} from "./helpers/workspace";

const OWNER = "app-link-update-owner";
const MEMBER_EMAIL = "app-link-update-member@dohc.test";
const APP = "registrations-form";

type Row = {
  publicationId: string;
  active: boolean;
  audience: string;
  grantId: string | null;
  shareId: string | null;
  sourceRevision?: string;
  successorPublicationId?: string | null;
};

test("@app-link-update a copied app link opens each new version of a Collection app, from the window, the CLI, and a restore", async ({}, info) => {
  test.setTimeout(300_000);
  const workspace = await createTempWorkspace();
  const workspaceId = randomUUID();
  const exchangeKey = randomBytes(32).toString("base64url");
  let desktop: LaunchedDesktopApp | null = null;
  let relay: SyncRelayHandle | null = null;
  let shared: Awaited<ReturnType<typeof startSharedDatasetBrowser>> | null = null;
  try {
    relay = await spawnSyncRelay({
      dbPath: join(workspace.baseDir, "relay", "relay.sqlite"),
      appPublications: true,
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: exchangeKey,
        publicViewerOrigin: sharedDatasetViewerOrigin,
      },
    });
    const token = `test:${OWNER}`;
    const claim = await fetch(`${relay.baseUrl}/sync/workspaces`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId }),
    });
    expect(claim.ok).toBe(true);
    await seedWorkspaceManifest(workspace, workspaceId);
    await seedWorkspaceRegistry(workspace, [
      {
        workspaceId,
        rootPath: workspace.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER },
      },
    ]);
    await seedCloudCredentials(workspace, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      userId: OWNER,
      token,
    });
    shared = await startSharedDatasetBrowser({ relayUrl: relay.baseUrl, exchangeKey });
    desktop = await launchDesktopApp({
      workspace,
      env: { DOHC_TEST_SYNC_DEBOUNCE_MS: "150", DOHC_TEST_SYNC_BACKOFF_MS: "250" },
    });
    const { page, app } = desktop;
    const { browser } = shared;
    await openWorkspaceFromFirstRun(page, workspace);
    await waitForCliEndpoint(workspace.homeDir);

    const list = async (): Promise<Row[]> => {
      const listed = await page.evaluate(
        async (input) => window.dohcDesktop!.publishOwnerApp({ action: "list", ...input }),
        { workspaceId, appRoot: APP },
      );
      if (listed.kind !== "listed") throw Error("Expected publications.");
      return listed.publications as Row[];
    };
    const live = async (members: boolean) =>
      (await list()).filter((row) => row.active && (row.audience === "workspace") === members);
    const cli = async (command: string, input: unknown) =>
      JSON.parse(
        (await runDohcCli(workspace, ["app", command, JSON.stringify(input), "--json"])).stdout,
      ) as { approvalId: string; candidateDigest: string; publicationId: string };
    const shipVersion = async (text: string) =>
      appendFile(
        join(workspace.rootPath, APP, "frontend.js"),
        `\n;(() => { const v = document.createElement("h1"); v.textContent = ${JSON.stringify(text)}; document.body.prepend(v); })();\n`,
      );
    /** A guest opens the link copied from the first version and submits through whichever version it opens. */
    const guestSubmits = async (appUrl: string, version: string, name: string, shot: string) => {
      const guest = await browser.newPage();
      guest.on("pageerror", (error) => shared!.failures.push(error.message));
      await openAppLink(guest, appUrl);
      const form = guest.frameLocator("iframe");
      await expect(form.getByRole("heading", { name: version, exact: true })).toBeVisible();
      await form.getByLabel("Name", { exact: false }).fill(name);
      await form.getByRole("button", { name: "Submit", exact: true }).click();
      await expect(form.getByRole("status")).toHaveText("Response received.");
      await guest.screenshot({ path: info.outputPath(shot) });
      return guest;
    };
    const publication = page.getByTestId("app-publication-dialog");
    const linkRow = publication.getByTestId("app-publish-link");
    const membersRow = publication.getByTestId("app-publish-members");
    const status = (text: string) => publication.getByRole("status").filter({ hasText: text });
    const publishIn = async (row: Locator, button: string, done: string) => {
      await row.getByRole("button", { name: button, exact: true }).click();
      await publication.getByRole("button", { name: "Publish", exact: true }).click();
      await expect(status(done)).toBeVisible();
    };
    const openSharing = async () => {
      await page.getByTestId("app-view-review").click();
      await expect(publication).toBeVisible();
    };

    const memberUser = await test.step("Invite a workspace member", async () => {
      await openSettings(page);
      await page.getByTestId(settingsNavPin("members")).click();
      const members = page.getByTestId("settings-members-page");
      await members.getByTestId("settings-members-invite-email").fill(MEMBER_EMAIL);
      await members.getByTestId("settings-members-invite-send").click();
      await expect(
        members.getByTestId("settings-members-row").filter({ hasText: MEMBER_EMAIL }),
      ).toHaveAttribute("data-state", "active");
      await page.getByRole("button", { name: "Close settings", exact: true }).click();
      const { DatabaseSync } = createRequire(import.meta.url)(
        "node:sqlite",
      ) as typeof import("node:sqlite");
      const db = new DatabaseSync(relay!.dbPath, { readOnly: true });
      try {
        const people = JSON.parse(
          (await relayJson(relay!.baseUrl, token, `/sync/${workspaceId}/members`)).body,
        ) as { people: { memberId: string; email: string | null }[] };
        const memberId = people.people.find((person) => person.email === MEMBER_EMAIL)!.memberId;
        return String(
          (
            db
              .prepare("SELECT user_id FROM sync_relay_workspace_members WHERE member_id=?")
              .get(memberId) as { user_id: string }
          ).user_id,
        );
      } finally {
        db.close();
      }
    });

    const firstLink =
      await test.step("1. Publish v1 of a Collection form on a link and for members", async () => {
        await page.keyboard.press("ControlOrMeta+k");
        await page
          .getByTestId("command-palette")
          .getByRole("option", { name: "New Collection", exact: true })
          .click();
        const create = page.getByTestId("new-collection-dialog");
        await create.getByLabel("Collection name").fill("Registrations");
        await create.getByRole("button", { name: "Rules for Name" }).click();
        await create.getByLabel("Require Name").check();
        await create.getByTestId("new-collection-create").click();
        await expect(create).toBeHidden();
        const collection = page.getByRole("region", { name: "Registrations", exact: true });
        await createRecord(collection, "Before sharing");
        await collection.getByRole("button", { name: "Create form", exact: true }).click();
        const formDialog = page.getByTestId("create-dataset-form-dialog");
        await formDialog.getByRole("button", { name: "Create form", exact: true }).click();
        await expect(formDialog).toBeHidden();
        const tab = page.getByTestId(editorTabTestId(siteTabPath(APP)));
        await expect(tab).toHaveAttribute("aria-selected", "true");
        await expect(collection).toBeHidden();
        await publication.getByTestId("app-publication-approve").click();
        await expect(publication).toBeHidden();
        // The app can add a response, but its binding has no read of the organizer's list.
        const { dataset } = JSON.parse(
          await readFile(join(workspace.rootPath, APP, "app.publish.json"), "utf8"),
        );
        const { operations } = JSON.parse(
          await readFile(join(workspace.rootPath, dataset.datasetPath), "utf8"),
        );
        const submit = operations.find((op: { name: string }) => op.name === "records.create");
        expect(submit).toMatchObject({ access: "link", kind: "create" });
        expect(dataset.operationIds).toEqual([submit.operationId]);
        expect(await live(false)).toEqual([]);
        expect(await live(true)).toEqual([]);
        await openSharing();
        await publishIn(linkRow, "Create link", "App published. Anyone with the link can open it.");
        await expect(linkRow.getByTestId("app-publish-link-state")).toHaveText("Published");
        const appUrl = await copyAppLink(info, app, linkRow);
        await publishIn(membersRow, "Publish", "App published for workspace members.");
        await publication.getByRole("button", { name: "Close", exact: true }).click();
        const [linkV1] = await live(false);
        const [memberV1] = await live(true);
        const guest = await guestSubmits(appUrl, "Registrations form", "Guest on v1", "1-v1.png");
        // A separate browser profile on the same link starts with an empty form.
        const other = await browser.newPage();
        await openAppLink(other, appUrl);
        const fresh = other.frameLocator("iframe").getByLabel("Name", { exact: false });
        await expect(fresh).toBeEditable();
        await expect(fresh).toHaveValue("");
        await other.close();
        await openAppLink(guest, appUrl);
        const reopened = guest.frameLocator("iframe");
        await expect(reopened.getByRole("status")).toHaveText("Response received.");
        await expect(reopened.getByLabel("Name", { exact: false })).toHaveValue("");
        await reopened.getByRole("button", { name: "Submit another response" }).click();
        await expect(reopened.getByLabel("Name", { exact: false })).toBeEditable();
        await reopened.getByLabel("Name", { exact: false }).fill("Second answer");
        await expect(reopened.getByRole("button", { name: "Submit", exact: true })).toBeEnabled();
        await reopened.getByRole("button", { name: "Submit", exact: true }).click();
        await expect(reopened.getByRole("status")).toHaveText("Response received.");
        await guest.close();
        await page.getByRole("button", { name: "View records", exact: true }).click();
        const names = await fieldCells(collection, "Name");
        await expect(names.filter({ hasText: "Guest on v1" })).toHaveCount(1);
        await expect(names.filter({ hasText: "Second answer" })).toHaveCount(1);
        await expect(names.filter({ hasText: "Before sharing" })).toHaveCount(1);
        await tab.click();
        return { appUrl, linkV1: linkV1!, memberV1: memberV1! };
      });

    const { openTab, linkV2 } =
      await test.step("2. Publish v2 from the window: the copied link opens it", async () => {
        await shipVersion("Version 2");
        await openSharing();
        await expect(linkRow.getByTestId("app-publish-link-state")).toHaveText(
          "Changes not published",
        );
        await linkRow.getByRole("button", { name: "Publish changes", exact: true }).click();
        await expect(publication.getByTestId("app-publication-link-note")).toHaveText(
          "People who open the link, or an app link copied before, get the new version.",
        );
        await page.screenshot({ path: info.outputPath("2-publish-changes-review.png") });
        await publication.getByRole("button", { name: "Publish", exact: true }).click();
        await expect(status("Changes published.")).toBeVisible();
        await publishIn(membersRow, "Publish changes", "Changes published.");
        await publication.getByRole("button", { name: "Close", exact: true }).click();
        const linkRows = await live(false);
        expect(linkRows).toHaveLength(1);
        expect(linkRows[0]!.publicationId).not.toBe(firstLink.linkV1.publicationId);
        // The tab stays open on v2 while v3 ships.
        const tab = await guestSubmits(firstLink.appUrl, "Version 2", "Guest on v2", "2-v2.png");
        return { openTab: tab, linkV2: linkRows[0]! };
      });

    await test.step("3. Publish v3 from the CLI: the copied link opens it, and the open v2 tab says it was updated", async () => {
      await shipVersion("Version 3");
      const onLink = await cli("prepare", {
        workspaceId,
        appRoot: APP,
        shareId: linkV2.shareId,
        grantId: linkV2.grantId,
      });
      await cli("approve", {
        workspaceId,
        approvalId: onLink.approvalId,
        candidateDigest: onLink.candidateDigest,
      });
      const forMembers = await cli("prepare", { workspaceId, appRoot: APP, audience: "workspace" });
      await cli("approve", {
        workspaceId,
        approvalId: forMembers.approvalId,
        candidateDigest: forMembers.candidateDigest,
      });
      expect(await live(false)).toHaveLength(1);
      const [memberV3] = await live(true);
      // A member who opens the first member version gets the newest one.
      const described = await relayJson(
        relay!.baseUrl,
        `test:${memberUser}`,
        `/sync/${workspaceId}/app-publications/${firstLink.memberV1.publicationId}/backend/descriptor`,
      );
      expect(JSON.parse(described.body).publicationId).toBe(memberV3!.publicationId);
      (await guestSubmits(firstLink.appUrl, "Version 3", "Guest on v3", "3-v3.png")).close();
      await expect(openTab.getByRole("status")).toHaveText(LINK_REFUSALS.app_updated.error, {
        timeout: 40_000,
      });
      await openTab.screenshot({ path: info.outputPath("3-open-v2-tab.png") });
      await openTab.close();
    });

    await test.step("4. Restore v2 from Manage publications: one live version, and the copied link opens it", async () => {
      await openSharing();
      await publication.getByRole("button", { name: "Manage publications", exact: true }).click();
      // The link's v2, not the members' v2 built from the same source.
      const replaced = publication
        .getByRole("listitem")
        .filter({ hasText: "Replaced by a newer version" })
        .filter({ hasText: linkV2.sourceRevision!.slice(0, 12) })
        .filter({ hasNotText: "Workspace members" });
      await expect(replaced).toHaveCount(1);
      await page.screenshot({ path: info.outputPath("4-manage-publications.png") });
      await replaced.getByRole("button", { name: "Review and republish", exact: true }).click();
      await publication
        .getByRole("button", { name: "Republish this revision", exact: true })
        .click();
      await expect(status("App republished.")).toBeVisible();
      await publication.getByRole("button", { name: "Close", exact: true }).click();
      const linkRows = await live(false);
      expect(linkRows.map((row) => row.publicationId)).toEqual([linkV2.publicationId]);
      (
        await guestSubmits(firstLink.appUrl, "Version 2", "Guest after restore", "4-restored.png")
      ).close();
    });
    expect(shared.failures).toEqual([]);
  } catch (error) {
    if (relay)
      await info.attach("relay logs", {
        body: JSON.stringify(relay.diagnostics()),
        contentType: "application/json",
      });
    throw error;
  } finally {
    try {
      await shared?.close();
    } finally {
      try {
        await relay?.stop();
      } finally {
        await cleanupDesktopWorkspace(desktop, workspace);
      }
    }
  }
});
