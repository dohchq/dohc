import { expect, test } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { sendCliRequest } from "@dohc/cli/client";
import { CLI_PROTOCOL_VERSION } from "@dohc/cli/protocol";
import type {
  AppReadiness,
  OwnerAppPublicationRequest,
  OwnerAppPublicationResult,
} from "@dohc/cli/app-publication";
import { activityPin, settingsNavPin } from "../src/testPins";
import { launchDesktopApp } from "./helpers/desktopApp";
import { claimRelayWorkspace, relayJson } from "./helpers/relayPeer";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
} from "./helpers/workspace";

const OWNER = {
  token: "test:e2e-readiness-owner",
  user: "e2e-readiness-owner",
  email: "e2e-readiness-owner@dohc.test",
};
const MEMBER = { email: "e2e-readiness-ana@dohc.test" };

const appSource = (list: string, create: string, nameField: string) => `
let port;
window.addEventListener("message", (event) => {
  if (port || event.source !== window.parent || event.data?.kind !== "dohc-app-channel" || event.ports.length !== 1) return;
  port = event.ports[0];
  port.onmessage = ({ data }) => {
    document.getElementById("status").textContent = data.ok ? "Done" : "Refused " + data.status;
  };
  port.start();
});
document.getElementById("list").addEventListener("click", () => {
  port.postMessage({ id: crypto.randomUUID(), op: "backend.invoke", operation: ${JSON.stringify(list)}, idempotencyKey: crypto.randomUUID(), input: { limit: 50 } });
});
document.getElementById("add").addEventListener("click", () => {
  port.postMessage({ id: crypto.randomUUID(), op: "backend.invoke", operation: ${JSON.stringify(create)}, idempotencyKey: crypto.randomUUID(), input: { values: { ${JSON.stringify(nameField)}: "Lisbon" } } });
});
`;

test("@workspace-app-readiness an agent checks what a workspace app gives a member, then runs it as that member", async () => {
  test.setTimeout(300_000);
  const temp = await createTempWorkspace();
  const workspaceId = "app-readiness";
  let relay: SyncRelayHandle | null = null;
  let owner: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    relay = await spawnSyncRelay({
      dbPath: join(temp.baseDir, "relay", "relay.sqlite"),
      appPublications: true,
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "https://viewer.example.com",
      },
    });
    await claimRelayWorkspace({ baseUrl: relay.baseUrl, token: OWNER.token, workspaceId });
    await seedWorkspaceManifest(temp, workspaceId);
    await seedWorkspaceRegistry(temp, [
      {
        workspaceId,
        rootPath: temp.rootPath,
        remote: { serverUrl: relay.baseUrl, ownerUserId: OWNER.user },
      },
    ]);
    await seedCloudCredentials(temp, {
      serverUrl: relay.baseUrl,
      relayUrl: relay.baseUrl,
      email: OWNER.email,
      userId: OWNER.user,
      token: OWNER.token,
    });
    owner = await launchDesktopApp({
      workspace: temp,
      env: { DOHC_TEST_SYNC_DEBOUNCE_MS: "150", DOHC_TEST_SYNC_BACKOFF_MS: "250" },
    });
    const { page } = owner;
    await openWorkspaceFromFirstRun(page, temp);

    await page.keyboard.press("ControlOrMeta+k");
    await page
      .getByTestId("command-palette")
      .getByRole("option", { name: "New Collection", exact: true })
      .click();
    const create = page.getByTestId("new-collection-dialog");
    await create.getByLabel("Collection name").fill("Trips");
    await create.getByTestId("new-collection-create").click();
    await expect(create).toBeHidden();
    const dataset = (input: Record<string, unknown>) =>
      page.evaluate(
        async (request) => window.dohcDesktop!.dataset(request as never) as Promise<unknown>,
        { workspaceId, ...input },
      );
    const tripsPath = async () =>
      (
        (await dataset({ action: "list" })) as {
          datasets: Array<{ datasetPath: string; name: string }>;
        }
      ).datasets.find((entry) => entry.name === "Trips")?.datasetPath;
    await expect.poll(tripsPath).toBeTruthy();
    const datasetPath = (await tripsPath())!;
    const { dataset: trips } = (await dataset({ action: "describe", datasetPath })) as {
      dataset: {
        revision: number;
        revisionSha256: string;
        tables: Array<{ fields: Array<{ fieldId: string; name: string }> }>;
        operations: Array<{ operationId: string; kind: string; name: string }>;
      };
    };
    const nameField = trips.tables[0]!.fields.find((field) => field.name === "Name")!.fieldId;
    const read = trips.operations.find((operation) => operation.kind === "read")!;
    const add = trips.operations.find((operation) => operation.kind === "create")!;
    const pinned = { datasetPath, revision: trips.revision, revisionSha256: trips.revisionSha256 };
    await dataset({
      action: "invoke",
      ...pinned,
      operationId: add.operationId,
      input: { values: { [nameField]: "Kyoto" } },
      idempotencyKey: "seed-kyoto",
    });
    const liveRows = async () =>
      JSON.stringify(
        await dataset({
          action: "invoke",
          ...pinned,
          operationId: read.operationId,
          input: { limit: 50 },
          idempotencyKey: crypto.randomUUID(),
        }),
      );
    const before = await liveRows();
    expect(before).toContain("Kyoto");

    await page.getByTestId(activityPin("settings")).click();
    await page.getByTestId(settingsNavPin("general")).click();
    await page.getByTestId(settingsNavPin("members")).click();
    const members = page.getByTestId("settings-members-page");
    await members.getByTestId("settings-members-invite-email").fill(MEMBER.email);
    await members.getByTestId("settings-members-invite-send").click();
    await expect(
      members.getByTestId("settings-members-row").filter({ hasText: MEMBER.email }),
    ).toHaveAttribute("data-state", "active");
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    const people = await relayJson(relay.baseUrl, OWNER.token, `/sync/${workspaceId}/members`);
    const anaId = (
      JSON.parse(people.body) as { people: { memberId: string; email: string | null }[] }
    ).people.find((person) => person.email === MEMBER.email)!.memberId;

    await mkdir(join(temp.rootPath, "apps", "trip-board"), { recursive: true });
    await writeFile(
      join(temp.rootPath, "apps", "trip-board", "app.publish.json"),
      JSON.stringify({
        version: 1,
        entryPath: "index.html",
        inputs: ["index.html", "app.js"],
        packageMap: {},
        dataset: {
          kind: "dataset",
          datasetPath,
          operationIds: [read.operationId, add.operationId],
        },
      }),
    );
    await writeFile(
      join(temp.rootPath, "apps", "trip-board", "index.html"),
      '<!doctype html><button id="list">List trips</button><button id="add">Add trip</button><p id="status"></p><script type="module" src="./app.js"></script>',
    );
    await writeFile(
      join(temp.rootPath, "apps", "trip-board", "app.js"),
      appSource(read.name, add.name, nameField),
    );

    const publish = (request: OwnerAppPublicationRequest) =>
      page.evaluate((input) => window.dohcDesktop!.publishOwnerApp(input), request);
    let prepared = null as OwnerAppPublicationResult | null;
    await expect
      .poll(
        async () => {
          prepared = await publish({
            action: "prepare",
            workspaceId,
            appRoot: "apps/trip-board",
            audience: "workspace",
          }).catch(() => null);
          return prepared?.kind;
        },
        { timeout: 60_000 },
      )
      .toBe("prepared");
    const candidate = prepared as OwnerAppPublicationResult | null;
    if (candidate?.kind !== "prepared") throw new Error("Expected a prepared app.");
    const approved = await publish({
      action: "approve",
      workspaceId,
      approvalId: candidate.approvalId,
      candidateDigest: candidate.candidateDigest,
    });
    if (approved.kind !== "published") throw new Error("Expected an approved app.");
    const publicationId = approved.publicationId;

    const shareRows = () => {
      const { DatabaseSync } = createRequire(import.meta.url)(
        "node:sqlite",
      ) as typeof import("node:sqlite");
      const db = new DatabaseSync(relay!.dbPath, { readOnly: true });
      try {
        return db.prepare("SELECT COUNT(*) AS n FROM sync_relay_share_grants").get() as {
          n: number;
        };
      } finally {
        db.close();
      }
    };
    const grantsBefore = shareRows().n;

    const cli = async (request: OwnerAppPublicationRequest) =>
      (await sendCliRequest(
        {
          protocolVersion: CLI_PROTOCOL_VERSION,
          verb: "appPublication",
          args: { cwd: temp.rootPath, actor: "agent", request },
        },
        { stateDir: temp.homeDir },
      )) as OwnerAppPublicationResult;
    const readiness = () =>
      cli({ action: "readiness", workspaceId, publicationId }) as Promise<AppReadiness>;

    await expect
      .poll(async () => (await readiness()).collections.map((entry) => entry.state), {
        timeout: 60_000,
      })
      .toEqual(["ready"]);
    const ready = await readiness();
    expect(ready).toMatchObject({
      kind: "readiness",
      publicationId,
      appRoot: "apps/trip-board",
      state: "active",
      members: [{ memberId: anaId, opens: true }],
    });
    const anaOps = ready.members[0]!.collections[0]?.operations ?? [];
    expect(anaOps).not.toContain(add.name);

    const steps = [
      {
        kind: "click" as const,
        selector: "#add",
        expectBackend: { op: "backend.invoke" as const, operation: add.name, status: 200 },
      },
      { kind: "waitFor" as const, selector: "#status", textIncludes: "Done" },
    ];
    const refused = await cli({
      action: "verifyFrontend",
      workspaceId,
      publicationId,
      memberId: anaId,
      steps,
    });
    expect(refused).toMatchObject({
      kind: "frontendVerified",
      ok: false,
      target: { kind: "publication", publicationId, audience: "workspace", memberId: anaId },
    });
    expect(JSON.stringify(refused)).toContain("operation_not_approved");

    const asOwner = await cli({ action: "verifyFrontend", workspaceId, publicationId, steps });
    expect(asOwner).toMatchObject({ ok: true, target: { audience: "workspace" } });

    const { DatabaseSync } = createRequire(import.meta.url)(
      "node:sqlite",
    ) as typeof import("node:sqlite");
    const db = new DatabaseSync(relay.dbPath, { readOnly: true });
    const grant = db
      .prepare(
        "SELECT g.grant_id FROM sync_relay_share_grants g JOIN sync_relay_workspace_members m ON m.user_id = g.principal_user_id WHERE m.member_id = ? AND g.status = 'active'",
      )
      .get(anaId) as { grant_id: string };
    db.close();
    await dataset({
      action: "setGrant",
      datasetPath,
      grantId: grant.grant_id,
      grant: {
        revision: trips.revision,
        revisionSha256: trips.revisionSha256,
        operationIds: [read.operationId, add.operationId],
        discover: true,
      },
    });
    await expect
      .poll(
        async () =>
          (
            (await cli({
              action: "readiness",
              workspaceId,
              publicationId,
              memberId: anaId,
            })) as AppReadiness
          ).members[0]?.collections[0],
        { timeout: 30_000 },
      )
      .toMatchObject({ operations: [read.name] });
    const asAna = await cli({
      action: "verifyFrontend",
      workspaceId,
      publicationId,
      memberId: anaId,
      steps: [
        {
          kind: "click",
          selector: "#list",
          expectBackend: { op: "backend.invoke", operation: read.name, status: 200 },
        },
        { kind: "waitFor", selector: "#status", textIncludes: "Done" },
      ],
    });
    expect(asAna).toMatchObject({
      ok: true,
      stage: "complete",
      target: { publicationId, audience: "workspace", memberId: anaId },
    });
    const stillRefused = await cli({
      action: "verifyFrontend",
      workspaceId,
      publicationId,
      memberId: anaId,
      steps,
    });
    expect(stillRefused).toMatchObject({ ok: false });
    expect(JSON.stringify(stillRefused)).toContain("operation_not_approved");

    expect(await liveRows()).toBe(before);
    expect(shareRows().n).toBe(grantsBefore);
    expect(JSON.stringify(await readiness())).not.toContain("Kyoto");
  } finally {
    await relay?.stop();
    await cleanupDesktopWorkspace(owner, temp);
  }
});
