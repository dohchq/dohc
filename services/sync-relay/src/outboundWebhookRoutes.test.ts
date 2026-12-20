import { createHash } from "node:crypto";
import { folderMarkerText } from "@dohc/security-contract/access-rules";
import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";
import {
  parseAutomationsFile,
  type AutomationHttpStep,
} from "@dohc/workspace-contracts/automations";
import {
  computeHttpStepApprovalDigest,
  workspaceSecretApprovalBindings,
} from "@dohc/workspace-contracts/http-step-approvals";
import {
  SafeOutboundError,
  type SafeOutboundDestination,
  type SafeOutboundRequest,
  type SafeOutboundResponse,
} from "@dohc/service-http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import {
  closeTestStorages,
  countRows,
  createShare,
  jsonBody,
  LINK_KEY,
  putBlob,
  request,
  storagePath,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "./testing";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import { MAX_LISTED_CANVAS_LIST_FOLDERS } from "./incomingWebhookRoutes";
import { CANVAS_LIST_FOLDER_INSERT_SQL } from "./storage/canvasListFolders";
import type { StorageContext } from "./storage/context";

afterEach(async () => {
  await closeTestStorages();
});

const OWNER = "owner";
const WORKSPACE = "ws-hook-1";
const COLLECTION = "Tasks";
const COLLECTION_SCHEMA = "name: Tasks\nfields:\n  Title:\n    type: text\n";

const resolveDesktopOrOtherSession: ResolveAccountSession = async (req) => {
  const match = /^Bearer (user|browser|phone):([^ ]+)$/u.exec(
    req.headers.get("authorization") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  const kind = match[1] === "browser" ? "browser" : match[1] === "phone" ? "phone" : "desktop";
  return {
    userId: match[2]!,
    sessionId: `${kind}:${match[2]!}`,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: kind,
  };
};

function fakeDestination(rawUrl: string): SafeOutboundDestination {
  const url = new URL(rawUrl);
  return {
    href: url.href,
    url,
    canonicalHost: url.hostname.toLowerCase(),
    address: "93.184.216.34",
    family: 4,
  };
}

const commitStateByHandler = new WeakMap<
  SyncRelayHandler,
  { seq: number; blobs: Map<string, string> }
>();

async function commitFiles(
  handler: SyncRelayHandler,
  files: ReadonlyArray<{ objectId: string; path: string; text: string }>,
): Promise<void> {
  let state = commitStateByHandler.get(handler);
  if (!state) {
    state = { seq: 0, blobs: new Map() };
    commitStateByHandler.set(handler, state);
  }
  for (const file of files) {
    const blobSha256 = await putBlob(handler, OWNER, WORKSPACE, file.text);
    const previousBlobSha256 = state.blobs.get(file.path) ?? null;
    const originSeq = state.seq++;
    const response = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/log`,
        jsonBody({
          originId: "origin-owner",
          ops: [
            {
              originSeq,
              opKind: "moment.append",
              recordedAtMs: 1_000 + originSeq,
              payload: {
                momentId: `m-${originSeq}`,
                versionId: "main",
                objectId: file.objectId,
                path: file.path,
                recordedAtMs: 1_000 + originSeq,
                operation: "write",
                payloadAfterBlobSha256: blobSha256,
                payloadAfterPath: file.path,
                payloadAfterContentKind: "text",
                payloadAfterByteLength: Buffer.byteLength(file.text, "utf8"),
                metadata: { origin: "user" },
                payloadBeforeBlobSha256: previousBlobSha256,
                payloadBeforePath: previousBlobSha256 ? file.path : null,
                beforePresent: previousBlobSha256 ? "present" : "null",
              },
            },
          ],
        }),
      ),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    state.blobs.set(file.path, blobSha256);
  }
}

const SAMPLE_YAML = `version: 1
automations:
  - id: notify-hook
    name: Notify webhook
    when: record-added
    do:
      - run-file: helper.js
        as: computed
      - http: https://api.resend.com/emails
        headers:
          X-Fixed: literal-value
          X-Dynamic: '=computed'
        secret-headers:
          Authorization:
            secret: RESEND_API_KEY
            prefix: 'Bearer '
        body:
          title: '=record.Title'
`;

const HELPER_JS = 'export default () => "computed-v1";';

function secretBindingsIn(storage: Pick<SyncRelayStorage, "listWorkspaceSecrets">) {
  return workspaceSecretApprovalBindings(storage.listWorkspaceSecrets(WORKSPACE));
}

function approvalFor(
  yamlText: string,
  helperText: string,
  stepOrdinal = 1,
  collectionId = "obj-schema",
  storage?: Pick<SyncRelayStorage, "listWorkspaceSecrets">,
): string {
  const parsed = parseAutomationsFile(yamlText);
  if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid") {
    throw new Error("Invalid test YAML");
  }
  const automation = parsed.entries[0].automation;
  const httpStep = automation.do[stepOrdinal] as AutomationHttpStep;
  return computeHttpStepApprovalDigest({
    collectionId,
    collectionPath: COLLECTION,
    automationId: automation.id,
    step: httpStep,
    secretBindings: storage ? secretBindingsIn(storage) : new Map(),
  })!;
}

async function approveStep(
  handler: SyncRelayHandler,
  approvalDigest: string,
  automationId: string,
  stepOrdinal: number,
): Promise<void> {
  const response = await handler(
    request(
      OWNER,
      `/sync/${WORKSPACE}/webhooks/http-approvals`,
      jsonBody({
        approvalDigest,
        collectionId: "obj-schema",
        collectionPath: COLLECTION,
        automationId,
        stepOrdinal,
      }),
    ),
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

async function setup(overrides: HandlerOverrides = {}) {
  const storage = (await testStorage()) as StorageContext;
  storage.workspaces.claim({ workspaceId: WORKSPACE, ownerUserId: OWNER, createdAtMs: 1 });
  const sent: SafeOutboundRequest[] = [];
  const handler = testHandler(storage, {
    resolvePhoneCapableAccountSession: resolveDesktopOrOtherSession,
    resolveOutboundDestination: async (rawUrl) => fakeDestination(rawUrl),
    sendOutboundRequest: async (req) => {
      sent.push(req);
      return 200;
    },
    ...overrides,
  });
  return { storage, handler, sent };
}

describe("outbound webhook relay routes (Model E1)", () => {
  it("enforces desktop-only Bearer auth, refuses unapproved or unsynced definitions, verifies committed files + secrets + host pinning, and deduplicates by deliveryId", async () => {
    const { storage, handler, sent } = await setup();

    const browserReq = new Request(`http://relay.test/sync/${WORKSPACE}/webhooks/http-approvals`, {
      headers: { authorization: `Bearer browser:${OWNER}` },
    });
    expect((await handler(browserReq)).status).toBe(404);

    const phoneReq = new Request(`http://relay.test/sync/${WORKSPACE}/webhooks/http-approvals`, {
      headers: { authorization: `Bearer phone:${OWNER}` },
    });
    expect((await handler(phoneReq)).status).toBe(404);

    const otherOwner = await handler(
      request("other", `/sync/${WORKSPACE}/webhooks/http-approvals`),
    );
    expect(otherOwner.status).toBe(404);

    const cookieReq = new Request(`http://relay.test/sync/${WORKSPACE}/webhooks/http-approvals`, {
      headers: { cookie: "better-auth.session_token=abc" },
    });
    expect((await handler(cookieReq)).status).toBe(404);

    const digest = approvalFor(SAMPLE_YAML, HELPER_JS);
    const deliveryId = createHash("sha256").update("delivery-1").digest("hex");
    const dispatchPayload = {
      collectionId: "obj-schema",
      collectionPath: COLLECTION,
      automationId: "notify-hook",
      stepOrdinal: 1,
      approvalDigest: digest,
      deliveryId,
      chainDepth: 0,
      evaluatedSafeHeaders: [
        { name: "X-Fixed", value: "spoofed-by-caller" },
        { name: "X-Dynamic", value: "computed-v1" },
      ],
      evaluatedBody: JSON.stringify({ title: "Hello" }),
      defaultContentType: "application/json" as const,
    };

    const unsynced = await handler(
      request(OWNER, `/sync/${WORKSPACE}/webhooks/outbound-dispatch`, jsonBody(dispatchPayload)),
    );
    expect(unsynced.status).toBe(409);
    expect(await unsynced.json()).toMatchObject({
      ok: false,
      error: "definition_not_synced",
      beforeSend: true,
    });

    await commitFiles(handler, [
      { objectId: "obj-schema", path: `${COLLECTION}/collection.yaml`, text: COLLECTION_SCHEMA },
      { objectId: "obj-auto", path: `${COLLECTION}/automations.yaml`, text: SAMPLE_YAML },
      { objectId: "obj-helper", path: `${COLLECTION}/helper.js`, text: HELPER_JS },
    ]);

    const unapproved = await handler(
      request(OWNER, `/sync/${WORKSPACE}/webhooks/outbound-dispatch`, jsonBody(dispatchPayload)),
    );
    expect(unapproved.status).toBe(403);
    expect(await unapproved.json()).toMatchObject({
      ok: false,
      error: "approval_required",
      beforeSend: true,
    });
    expect(sent).toHaveLength(0);

    const approveRes = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/http-approvals`,
        jsonBody({
          approvalDigest: digest,
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "notify-hook",
          stepOrdinal: 1,
        }),
      ),
    );
    expect(approveRes.status).toBe(200);
    expect(
      await (await handler(request(OWNER, `/sync/${WORKSPACE}/webhooks/http-approvals`))).json(),
    ).toEqual({
      ok: true,
      approvals: [digest],
      secrets: [],
    });

    // Mismatched approvalDigest (caller evaluated a different revision than committed) must be refused before sending.
    const mismatchedDigestRes = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          ...dispatchPayload,
          approvalDigest: "0".repeat(64),
          deliveryId: createHash("sha256").update("delivery-mismatch").digest("hex"),
        }),
      ),
    );
    expect(mismatchedDigestRes.status).toBe(409);
    expect(await mismatchedDigestRes.json()).toMatchObject({
      ok: false,
      error: "definition_not_synced",
      beforeSend: true,
    });
    expect(sent).toHaveLength(0);

    // Put a secret pinned to a DIFFERENT host first -> must fail with secret_host_denied and beforeSend: true.
    const wrongHostSecret = await handler(
      request(OWNER, `/sync/${WORKSPACE}/secrets/RESEND_API_KEY`, {
        ...jsonBody({
          mode: "create",
          usage: "http-header",
          value: "re_live_top_secret_token",
          allowedHosts: ["other.example.com"],
        }),
        method: "PUT",
      }),
    );
    expect(wrongHostSecret.status).toBe(200);

    const approvedBeforeSecret = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          ...dispatchPayload,
          deliveryId: createHash("sha256").update("delivery-before-secret").digest("hex"),
        }),
      ),
    );
    expect(approvedBeforeSecret.status).toBe(409);
    expect(await approvedBeforeSecret.json()).toMatchObject({
      ok: false,
      error: "definition_not_synced",
      reason: expect.stringContaining("A secret this step uses changed"),
    });
    dispatchPayload.approvalDigest = approvalFor(SAMPLE_YAML, HELPER_JS, 1, "obj-schema", storage);
    await approveStep(handler, dispatchPayload.approvalDigest, "notify-hook", 1);

    const wrongHostDelivery = createHash("sha256").update("delivery-wrong-host").digest("hex");
    const hostDenied = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({ ...dispatchPayload, deliveryId: wrongHostDelivery }),
      ),
    );
    expect(hostDenied.status).toBe(200);
    const hostDeniedJson = (await hostDenied.json()) as {
      ok: boolean;
      error: string;
      reason: string;
      beforeSend?: boolean;
    };
    expect(hostDeniedJson).toMatchObject({
      ok: false,
      error: "secret_host_denied",
      beforeSend: true,
    });
    expect(hostDeniedJson.reason).not.toContain("re_live_top_secret_token");
    expect(sent).toHaveLength(0);

    // Replace secret with api.resend.com pinned.
    const fixedSecret = await handler(
      request(OWNER, `/sync/${WORKSPACE}/secrets/RESEND_API_KEY`, {
        ...jsonBody({
          mode: "replace",
          usage: "http-header",
          value: "re_live_top_secret_token",
          allowedHosts: ["api.resend.com"],
        }),
        method: "PUT",
      }),
    );
    expect(fixedSecret.status).toBe(200);
    dispatchPayload.approvalDigest = approvalFor(SAMPLE_YAML, HELPER_JS, 1, "obj-schema", storage);
    await approveStep(handler, dispatchPayload.approvalDigest, "notify-hook", 1);

    // Retrying the same wrongHostDelivery ID after fixing the secret now succeeds because the prior failure was beforeSend.
    const retriedDelivery = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({ ...dispatchPayload, deliveryId: wrongHostDelivery }),
      ),
    );
    expect(retriedDelivery.status).toBe(200);
    expect(await retriedDelivery.json()).toEqual({ ok: true, status: 200 });
    expect(sent).toHaveLength(1);
    sent.length = 0;

    // Spoofed undeclared header must be refused.
    const extraHeader = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          ...dispatchPayload,
          evaluatedSafeHeaders: [{ name: "X-Evil", value: "nope" }],
        }),
      ),
    );
    expect(extraHeader.status).toBe(400);
    expect(await extraHeader.json()).toMatchObject({ ok: false, error: "invalid_headers" });

    // Valid dispatch succeeds, restores literal X-Fixed over caller spoof, injects secret + standard headers.
    const dispatched = await handler(
      request(OWNER, `/sync/${WORKSPACE}/webhooks/outbound-dispatch`, jsonBody(dispatchPayload)),
    );
    expect(dispatched.status).toBe(200);
    expect(await dispatched.json()).toEqual({ ok: true, status: 200 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers["X-Fixed"]).toBe("literal-value");
    expect(sent[0]!.headers["X-Dynamic"]).toBe("computed-v1");
    expect(sent[0]!.headers["Authorization"]).toBe("Bearer re_live_top_secret_token");
    expect(sent[0]!.headers["User-Agent"]).toBe("dohc-automation/1");
    expect(sent[0]!.headers["X-Dohc-Delivery-Id"]).toBe(deliveryId);
    expect(sent[0]!.headers["X-Dohc-Chain-Depth"]).toBe("1");

    // Atomic deduplication by deliveryId: second call never sends again.
    const duplicate = await handler(
      request(OWNER, `/sync/${WORKSPACE}/webhooks/outbound-dispatch`, jsonBody(dispatchPayload)),
    );
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ ok: true, status: 200, deduplicated: true });
    expect(sent).toHaveLength(1);

    const rotated = await handler(
      request(OWNER, `/sync/${WORKSPACE}/secrets/RESEND_API_KEY`, {
        ...jsonBody({
          mode: "replace",
          usage: "http-header",
          value: "re_live_rotated_token",
          allowedHosts: ["api.resend.com"],
        }),
        method: "PUT",
      }),
    );
    expect(rotated.status).toBe(200);
    const afterRotation = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          ...dispatchPayload,
          deliveryId: createHash("sha256").update("delivery-after-rotation").digest("hex"),
        }),
      ),
    );
    expect(await afterRotation.json()).toEqual({ ok: true, status: 200 });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.headers["Authorization"]).toBe("Bearer re_live_rotated_token");

    // Only a workspace member who can edit the Collection stops dispatch.
    const invitedMember = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/members/invites`,
        jsonBody({ email: "member@dohc.test", workspaceName: "Community" }),
      ),
    );
    expect(invitedMember.status, await invitedMember.clone().text()).toBe(200);
    const members = (await invitedMember.json()) as {
      people: Array<{ email: string | null; memberId: string }>;
    };
    const memberId = members.people.find((person) => person.email === "member@dohc.test")?.memberId;
    expect(memberId).toBeDefined();
    const pendingInvite = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/members/invites`,
        jsonBody({ email: "no-account-yet@example.com", workspaceName: "Community" }),
      ),
    );
    expect(pendingInvite.status, await pendingInvite.clone().text()).toBe(200);
    const setMemberLevel = async (level: "view" | "edit") =>
      expect(
        (await handler(request(OWNER, `/sync/${WORKSPACE}/members/level`, jsonBody({ level }))))
          .status,
      ).toBe(200);
    const dispatchAs = (name: string) =>
      handler(
        request(
          OWNER,
          `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
          jsonBody({
            ...dispatchPayload,
            deliveryId: createHash("sha256").update(name).digest("hex"),
          }),
        ),
      );
    const afterCommentMember = await dispatchAs("delivery-after-comment-member");
    expect(afterCommentMember.status, await afterCommentMember.clone().text()).toBe(200);
    expect(sent).toHaveLength(3);
    await setMemberLevel("view");
    expect((await dispatchAs("delivery-after-view-member")).status).toBe(200);
    expect(sent).toHaveLength(4);
    await setMemberLevel("edit");
    const afterEditMember = await dispatchAs("delivery-after-edit-member");
    expect(afterEditMember.status).toBe(403);
    expect(await afterEditMember.json()).toMatchObject({ ok: false, error: "reach_stopped" });
    expect(sent).toHaveLength(4);
    expect(
      (await handler(request(OWNER, `/sync/${WORKSPACE}/members/${memberId}/remove`, jsonBody({}))))
        .status,
    ).toBe(200);
    // An unclaimed pending Edit invite does not hold outbound HTTP steps until claimed.
    expect((await dispatchAs("delivery-after-pending-edit-invite")).status).toBe(200);
    expect(sent).toHaveLength(5);
    const viewRule = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/members/folder-rules`,
        jsonBody({ folder: COLLECTION, members: "view", people: [] }),
      ),
    );
    expect(viewRule.status, await viewRule.clone().text()).toBe(200);
    const { folderRules } = (await viewRule.json()) as {
      folderRules: Array<{ ruleId: string; revision: number; folders: Array<{ path: string }> }>;
    };
    const rule = folderRules.find((entry) => entry.folders.some((f) => f.path === COLLECTION))!;
    await commitFiles(handler, [
      {
        objectId: "obj-marker",
        path: `${COLLECTION}/.dohc-access`,
        text: folderMarkerText(rule.ruleId, rule.revision),
      },
    ]);
    const afterViewRule = await dispatchAs("delivery-pending-edit-invite-under-view-rule");
    expect(afterViewRule.status, await afterViewRule.clone().text()).toBe(200);
    expect(sent).toHaveLength(6);

    // Sharing Collection with Edit access immediately stops dispatch authoritatively.
    await createShare(handler, OWNER, WORKSPACE, {
      recipientUserId: "collaborator",
      paths: [COLLECTION],
      access: "edit",
    });
    const afterShare = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          ...dispatchPayload,
          deliveryId: createHash("sha256").update("delivery-after-share").digest("hex"),
        }),
      ),
    );
    expect(afterShare.status).toBe(403);
    expect(await afterShare.json()).toMatchObject({ ok: false, error: "reach_stopped" });
    expect(sent).toHaveLength(6);

    // Narrowing an Edit link to View (generation stays 1) and Group read-write shares both preserve everShared.
    const viewOnly = await setup();
    await createShare(viewOnly.handler, OWNER, WORKSPACE, {
      recipientUserId: "viewer",
      paths: [COLLECTION],
      access: "view",
    });
    expect(viewOnly.storage.automationWorkspaceInfo(WORKSPACE)?.everShared).toBe(false);
    const narrowed = await setup();
    expect(
      narrowed.storage.createFileLinkShare({
        share: {
          shareId: "s-edit-link",
          workspaceId: WORKSPACE,
          granterUserId: OWNER,
          selectorJson: JSON.stringify({
            paths: [COLLECTION],
            versionId: null,
          }),
          createdAtMs: 1,
        },
        grant: {
          grantId: "g-edit-link",
          shareId: "s-edit-link",
          principalKind: "link",
          principalUserId: null,
          principalEmail: null,
          access: "edit",
          generation: 1,
          status: "active",
          createdAtMs: 1,
          revokedAtMs: null,
          parentGrantId: null,
        },
        credential: {
          credentialId: "c-edit-link",
          grantId: "g-edit-link",
          generation: 1,
          secretHash: createHash("sha256").update("edit-link-secret").digest("hex"),
          secretSealed: null,
          mintedAtMs: 1,
          retiredAtMs: null,
        },
        guard: () => {},
      }),
    ).toBe(true);
    expect(narrowed.storage.automationWorkspaceInfo(WORKSPACE)?.everShared).toBe(true);
    // Simulate a pre-upgrade Edit link (no history row yet) being narrowed to View with generation 1.
    narrowed.storage.db
      .prepare("DELETE FROM sync_relay_workspace_editor_history WHERE workspace_id = ?")
      .run(WORKSPACE);
    const retuned = narrowed.storage.retuneShareGrant({
      shareId: "s-edit-link",
      grantId: "g-edit-link",
      access: "view",
      changedAtMs: 2,
      expectedDependentGrantIds: [],
      guard: () => {},
    });
    expect(retuned.ok).toBe(true);
    expect(narrowed.storage.automationWorkspaceInfo(WORKSPACE)?.everShared).toBe(true);
    const groupRw = await setup();
    expect(
      groupRw.storage.createShare({
        share: {
          shareId: "s-group-rw",
          workspaceId: WORKSPACE,
          granterUserId: OWNER,
          selectorJson: JSON.stringify({
            kind: "group",
            channelWireId: "ch-1",
            paths: ["Group"],
            versionId: null,
          }),
          createdAtMs: 1,
        },
        grant: {
          grantId: "g-group-rw",
          shareId: "s-group-rw",
          principalKind: "user",
          principalUserId: "collab",
          principalEmail: null,
          access: "read-write",
          generation: 1,
          status: "active",
          createdAtMs: 1,
          revokedAtMs: null,
          parentGrantId: null,
        },
      }),
    ).toBe(true);
    expect(groupRw.storage.automationWorkspaceInfo(WORKSPACE)?.everShared).toBe(true);

    // Account deletion cascade purges approvals and dispatches.
    const dbPath = storagePath(storage);
    expect(countRows(dbPath, "sync_relay_http_approvals")).toBe(2);
    expect(countRows(dbPath, "sync_relay_http_dispatches")).toBe(7);
    initializeAccountDeletion(storage, LINK_KEY);
    const fenced = fenceAccount(storage, LINK_KEY, OWNER, "owner@dohc.test");
    expect(fenced.manifest).not.toBeNull();
    purgeAccountRows(storage, OWNER, "owner@dohc.test", fenced.manifest!);
    expect(countRows(dbPath, "sync_relay_http_approvals")).toBe(0);
    expect(countRows(dbPath, "sync_relay_http_dispatches")).toBe(0);
  });

  it("enforces per-account concurrency cap of 2 and rejects chainDepth >= 4", async () => {
    const releases: Array<() => void> = [];
    const sendSpy = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          releases.push(() => resolve(204));
        }),
    );
    const { handler } = await setup({
      sendOutboundRequest: sendSpy,
    });
    const simpleYaml = `version: 1
automations:
  - id: ping
    name: Ping
    when: record-added
    do:
      - http: https://hooks.example.com/ping
`;
    await commitFiles(handler, [
      { objectId: "obj-schema", path: `${COLLECTION}/collection.yaml`, text: COLLECTION_SCHEMA },
      { objectId: "obj-auto", path: `${COLLECTION}/automations.yaml`, text: simpleYaml },
    ]);
    const parsed = parseAutomationsFile(simpleYaml);
    if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid") throw new Error("bad");
    const automation = parsed.entries[0].automation;
    const digest = computeHttpStepApprovalDigest({
      collectionId: "obj-schema",
      collectionPath: COLLECTION,
      automationId: automation.id,
      step: automation.do[0] as AutomationHttpStep,
      secretBindings: null,
    })!;
    await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/http-approvals`,
        jsonBody({
          approvalDigest: digest,
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "ping",
          stepOrdinal: 0,
        }),
      ),
    );

    const makeReq = (id: string, chainDepth = 0, evaluatedBody: string | null = null) =>
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "ping",
          stepOrdinal: 0,
          approvalDigest: digest,
          deliveryId: createHash("sha256").update(id).digest("hex"),
          chainDepth,
          evaluatedSafeHeaders: [],
          evaluatedBody,
          defaultContentType: null,
        }),
      );

    // Extra body when step declared none must fail 400.
    const unexpectedBody = await handler(makeReq("body-unexpected", 0, '{"evil":true}'));
    expect(unexpectedBody.status).toBe(400);
    expect(await unexpectedBody.json()).toMatchObject({ ok: false, error: "invalid_body" });

    // Chain depth >= 4 refused.
    const deep = await handler(makeReq("deep", 4));
    expect(deep.status).toBe(422);
    expect(await deep.json()).toMatchObject({ ok: false, error: "chain_depth_exceeded" });

    // Start 2 in-flight requests; 3rd must get 429 concurrency_limit.
    const p1 = handler(makeReq("c1"));
    const p2 = handler(makeReq("c2"));
    await vi.waitFor(() => expect(releases).toHaveLength(2));

    const third = await handler(makeReq("c3"));
    expect(third.status).toBe(429);
    expect(await third.json()).toMatchObject({ ok: false, error: "concurrency_limit" });

    releases.forEach((release) => release());
    expect((await p1).status).toBe(200);
    expect((await p2).status).toBe(200);
  });

  it("rechecks account fence and solo reach after DNS, redacts secret URL hostname on host-pin denial, and accepts JSON-expanded 64 KiB bodies", async () => {
    let clock = 1_700_000_000_000;
    let duringDns: (() => Promise<void>) | null = null;
    const { storage, handler, sent } = await setup({
      nowMs: () => clock,
      resolveOutboundDestination: async (rawUrl) => {
        if (duringDns) {
          const action = duringDns;
          duringDns = null;
          await action();
        }
        return fakeDestination(rawUrl);
      },
    });
    const secretUrlYaml = `version: 1
automations:
  - id: secret-hook
    name: Secret hook
    when: record-added
    do:
      - http:
          secret: PRIVATE_HOOK_URL
        secret-headers:
          Authorization:
            secret: HEADER_KEY
            prefix: 'Bearer '
        body: 'payload'
`;
    await commitFiles(handler, [
      { objectId: "obj-schema", path: `${COLLECTION}/collection.yaml`, text: COLLECTION_SCHEMA },
      { objectId: "obj-auto", path: `${COLLECTION}/automations.yaml`, text: secretUrlYaml },
    ]);
    const parsed = parseAutomationsFile(secretUrlYaml);
    if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid") throw new Error("bad");
    const automation = parsed.entries[0].automation;
    const secretHookDigest = (store: Pick<SyncRelayStorage, "listWorkspaceSecrets">) =>
      computeHttpStepApprovalDigest({
        collectionId: "obj-schema",
        collectionPath: COLLECTION,
        automationId: automation.id,
        step: automation.do[0] as AutomationHttpStep,
        secretBindings: secretBindingsIn(store),
      })!;
    await handler(
      request(OWNER, `/sync/${WORKSPACE}/secrets/PRIVATE_HOOK_URL`, {
        ...jsonBody({
          mode: "create",
          usage: "http-url",
          value: "https://secret-internal-host.example.com/hook/tok",
        }),
        method: "PUT",
      }),
    );
    await handler(
      request(OWNER, `/sync/${WORKSPACE}/secrets/HEADER_KEY`, {
        ...jsonBody({
          mode: "create",
          usage: "http-header",
          value: "hdr_secret_val",
          allowedHosts: ["other-allowed.example.com"],
        }),
        method: "PUT",
      }),
    );
    let digest = secretHookDigest(storage);
    await approveStep(handler, digest, "secret-hook", 0);

    // Host-pin denial on a secret URL must NOT reveal secret-internal-host.example.com.
    const pinDenied = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "secret-hook",
          stepOrdinal: 0,
          approvalDigest: digest,
          deliveryId: createHash("sha256").update("pin-denied-secret-url").digest("hex"),
          chainDepth: 0,
          evaluatedSafeHeaders: [],
          evaluatedBody: "hello",
          defaultContentType: "text/plain; charset=utf-8",
        }),
      ),
    );
    expect(pinDenied.status).toBe(200);
    const pinDeniedText = await pinDenied.text();
    expect(pinDeniedText).toContain("secret_host_denied");
    expect(pinDeniedText).not.toContain("secret-internal-host.example.com");
    expect(sent).toHaveLength(0);

    // Fix HEADER_KEY allowedHosts and test a 64 KiB body of alternating letters and newlines (~98 KiB JSON envelope).
    await handler(
      request(OWNER, `/sync/${WORKSPACE}/secrets/HEADER_KEY`, {
        ...jsonBody({
          mode: "replace",
          usage: "http-header",
          value: "hdr_secret_val",
          allowedHosts: ["secret-internal-host.example.com"],
        }),
        method: "PUT",
      }),
    );
    digest = secretHookDigest(storage);
    await approveStep(handler, digest, "secret-hook", 0);
    const expanded64kBody = "a\n".repeat(32 * 1024);
    expect(Buffer.byteLength(expanded64kBody, "utf8")).toBe(64 * 1024);
    const largeRes = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "secret-hook",
          stepOrdinal: 0,
          approvalDigest: digest,
          deliveryId: createHash("sha256").update("expanded-64k").digest("hex"),
          chainDepth: 0,
          evaluatedSafeHeaders: [],
          evaluatedBody: expanded64kBody,
          defaultContentType: "text/plain; charset=utf-8",
        }),
      ),
    );
    expect(largeRes.status).toBe(200);
    expect(await largeRes.json()).toEqual({ ok: true, status: 200 });
    expect(sent).toHaveLength(1);

    duringDns = async () => {
      const replaced = await handler(
        request(OWNER, `/sync/${WORKSPACE}/secrets/PRIVATE_HOOK_URL`, {
          ...jsonBody({
            mode: "replace",
            usage: "http-url",
            value: "https://secret-internal-host.example.com/hook/new",
          }),
          method: "PUT",
        }),
      );
      expect(replaced.status).toBe(200);
    };
    const replacedDuringDns = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "secret-hook",
          stepOrdinal: 0,
          approvalDigest: digest,
          deliveryId: createHash("sha256").update("replaced-during-dns").digest("hex"),
          chainDepth: 0,
          evaluatedSafeHeaders: [],
          evaluatedBody: "hello",
          defaultContentType: "text/plain; charset=utf-8",
        }),
      ),
    );
    expect(replacedDuringDns.status).toBe(409);
    expect(await replacedDuringDns.json()).toMatchObject({
      ok: false,
      error: "secret_changed",
      beforeSend: true,
    });
    expect(sent).toHaveLength(1);
    // Retrying after a clean URL rotation succeeds without re-approval, while deleting and recreating requires re-approval.
    const rotatedLink = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "secret-hook",
          stepOrdinal: 0,
          approvalDigest: digest,
          deliveryId: createHash("sha256").update("rotated-link").digest("hex"),
          chainDepth: 0,
          evaluatedSafeHeaders: [],
          evaluatedBody: "hello",
          defaultContentType: "text/plain; charset=utf-8",
        }),
      ),
    );
    expect(rotatedLink.status).toBe(200);
    expect(sent).toHaveLength(2);
    expect(
      (
        await handler(
          request(OWNER, `/sync/${WORKSPACE}/secrets/PRIVATE_HOOK_URL`, { method: "DELETE" }),
        )
      ).status,
    ).toBe(200);
    // Advance clock so the recreated secret gets a distinct createdAtMs.
    clock += 1_000;
    expect(
      (
        await handler(
          request(OWNER, `/sync/${WORKSPACE}/secrets/PRIVATE_HOOK_URL`, {
            ...jsonBody({
              mode: "create",
              usage: "http-url",
              value: "https://secret-internal-host.example.com/hook-recreated",
            }),
            method: "PUT",
          }),
        )
      ).status,
    ).toBe(200);
    const recreatedLink = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "secret-hook",
          stepOrdinal: 0,
          approvalDigest: digest,
          deliveryId: createHash("sha256").update("stale-link").digest("hex"),
          chainDepth: 0,
          evaluatedSafeHeaders: [],
          evaluatedBody: "hello",
          defaultContentType: "text/plain; charset=utf-8",
        }),
      ),
    );
    expect(recreatedLink.status).toBe(409);
    expect(await recreatedLink.json()).toMatchObject({ error: "definition_not_synced" });
    digest = secretHookDigest(storage);
    await approveStep(handler, digest, "secret-hook", 0);

    // Disabling the automation while DNS is pending must abort atomically at reservation without sending.
    const disabledYaml = secretUrlYaml.replace(
      "when: record-added",
      "enabled: false\n    when: record-added",
    );
    duringDns = async () => {
      await commitFiles(handler, [
        { objectId: "obj-auto", path: `${COLLECTION}/automations.yaml`, text: disabledYaml },
      ]);
    };
    const disabledDuringDns = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "secret-hook",
          stepOrdinal: 0,
          approvalDigest: digest,
          deliveryId: createHash("sha256").update("race-disable-during-dns").digest("hex"),
          chainDepth: 0,
          evaluatedSafeHeaders: [],
          evaluatedBody: "hello",
          defaultContentType: "text/plain; charset=utf-8",
        }),
      ),
    );
    expect(disabledDuringDns.status).toBe(409);
    expect(await disabledDuringDns.json()).toMatchObject({
      ok: false,
      error: "definition_not_synced",
      beforeSend: true,
    });
    expect(sent).toHaveLength(2);

    // Re-enable automation, then add an Edit share during DNS -> must abort before sendOutboundRequest runs.
    await commitFiles(handler, [
      { objectId: "obj-auto", path: `${COLLECTION}/automations.yaml`, text: secretUrlYaml },
    ]);
    duringDns = async () => {
      await createShare(handler, OWNER, WORKSPACE, {
        recipientUserId: "late-editor",
        paths: [COLLECTION],
        access: "edit",
      });
    };
    const raceShareRes = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "secret-hook",
          stepOrdinal: 0,
          approvalDigest: digest,
          deliveryId: createHash("sha256").update("race-share-during-dns").digest("hex"),
          chainDepth: 0,
          evaluatedSafeHeaders: [],
          evaluatedBody: "hello",
          defaultContentType: "text/plain; charset=utf-8",
        }),
      ),
    );
    expect(raceShareRes.status).toBe(403);
    expect(await raceShareRes.json()).toMatchObject({
      ok: false,
      error: "reach_stopped",
      beforeSend: true,
    });
    expect(sent).toHaveLength(2);

    // Fencing the account during DNS resolution must abort before sendOutboundRequest runs.
    const {
      storage: fenceStorage,
      handler: fenceHandler,
      sent: fenceSent,
    } = await setup({
      resolveOutboundDestination: async (rawUrl) => {
        initializeAccountDeletion(fenceStorage, LINK_KEY);
        fenceAccount(fenceStorage, LINK_KEY, OWNER, "owner@dohc.test");
        return fakeDestination(rawUrl);
      },
    });
    await commitFiles(fenceHandler, [
      { objectId: "obj-schema", path: `${COLLECTION}/collection.yaml`, text: COLLECTION_SCHEMA },
      { objectId: "obj-auto", path: `${COLLECTION}/automations.yaml`, text: secretUrlYaml },
    ]);
    await fenceHandler(
      request(OWNER, `/sync/${WORKSPACE}/secrets/PRIVATE_HOOK_URL`, {
        ...jsonBody({
          mode: "create",
          usage: "http-url",
          value: "https://secret-internal-host.example.com/hook/tok",
        }),
        method: "PUT",
      }),
    );
    await fenceHandler(
      request(OWNER, `/sync/${WORKSPACE}/secrets/HEADER_KEY`, {
        ...jsonBody({
          mode: "create",
          usage: "http-header",
          value: "hdr_secret_val",
          allowedHosts: ["secret-internal-host.example.com"],
        }),
        method: "PUT",
      }),
    );
    digest = secretHookDigest(fenceStorage);
    await approveStep(fenceHandler, digest, "secret-hook", 0);
    const fencedDuringDns = await fenceHandler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "secret-hook",
          stepOrdinal: 0,
          approvalDigest: digest,
          deliveryId: createHash("sha256").update("race-fence-during-dns").digest("hex"),
          chainDepth: 0,
          evaluatedSafeHeaders: [],
          evaluatedBody: "hello",
          defaultContentType: "text/plain; charset=utf-8",
        }),
      ),
    );
    expect(fencedDuringDns.status).toBe(404);
    expect(fenceSent).toHaveLength(0);
    expect(storage).toBeDefined();
  });

  it("preserves UTF-8 BOM in run-file hashes, rejects replacement Collections, and returns structured beforeSend on quota exhaustion", async () => {
    const { storage, handler, sent } = await setup();
    const bomHelper = `\uFEFFexport default () => "bom-v1";`;
    await commitFiles(handler, [
      {
        objectId: "obj-schema-bom",
        path: `${COLLECTION}/collection.yaml`,
        text: COLLECTION_SCHEMA,
      },
      { objectId: "obj-auto", path: `${COLLECTION}/automations.yaml`, text: SAMPLE_YAML },
      { objectId: "obj-helper", path: `${COLLECTION}/helper.js`, text: bomHelper },
    ]);
    await handler(
      request(OWNER, `/sync/${WORKSPACE}/secrets/RESEND_API_KEY`, {
        ...jsonBody({
          mode: "create",
          usage: "http-header",
          value: "re_bom_secret",
          allowedHosts: ["api.resend.com"],
        }),
        method: "PUT",
      }),
    );
    const bomDigest = approvalFor(SAMPLE_YAML, bomHelper, 1, "obj-schema-bom", storage);
    await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/http-approvals`,
        jsonBody({
          approvalDigest: bomDigest,
          collectionId: "obj-schema-bom",
          collectionPath: COLLECTION,
          automationId: "notify-hook",
          stepOrdinal: 1,
        }),
      ),
    );

    const bomRes = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema-bom",
          collectionPath: COLLECTION,
          automationId: "notify-hook",
          stepOrdinal: 1,
          approvalDigest: bomDigest,
          deliveryId: createHash("sha256").update("bom-delivery").digest("hex"),
          chainDepth: 0,
          evaluatedSafeHeaders: [
            { name: "X-Fixed", value: "literal-value" },
            { name: "X-Dynamic", value: "bom-v1" },
          ],
          evaluatedBody: JSON.stringify({ title: "BOM" }),
          defaultContentType: "application/json",
        }),
      ),
    );
    expect(bomRes.status).toBe(200);
    expect(await bomRes.json()).toEqual({ ok: true, status: 200 });
    expect(sent).toHaveLength(1);

    // Exhaust workspace quota before reservation -> must return structured beforeSend: true refusal.
    const originalUsage = Number(
      (
        storage.db
          .prepare("SELECT usage_bytes FROM sync_relay_workspace_usage WHERE workspace_id = ?")
          .get(WORKSPACE) as { usage_bytes: number }
      ).usage_bytes,
    );
    storage.db
      .prepare("UPDATE sync_relay_workspace_usage SET usage_bytes = ? WHERE workspace_id = ?")
      .run(storage.options.workspaceQuotaBytes, WORKSPACE);
    const quotaRes = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema-bom",
          collectionPath: COLLECTION,
          automationId: "notify-hook",
          stepOrdinal: 1,
          approvalDigest: bomDigest,
          deliveryId: createHash("sha256").update("quota-delivery").digest("hex"),
          chainDepth: 0,
          evaluatedSafeHeaders: [
            { name: "X-Fixed", value: "literal-value" },
            { name: "X-Dynamic", value: "bom-v1" },
          ],
          evaluatedBody: JSON.stringify({ title: "Quota" }),
          defaultContentType: "application/json",
        }),
      ),
    );
    expect(quotaRes.status).toBe(507);
    expect(await quotaRes.json()).toMatchObject({
      ok: false,
      error: "quota_exceeded",
      beforeSend: true,
    });
    expect(sent).toHaveLength(1);

    // Restore quota and replace Tasks/collection.yaml with a NEW objectId -> old approval must be refused.
    storage.db
      .prepare("UPDATE sync_relay_workspace_usage SET usage_bytes = ? WHERE workspace_id = ?")
      .run(originalUsage, WORKSPACE);
    await commitFiles(handler, [
      {
        objectId: "obj-schema-replaced",
        path: `${COLLECTION}/collection.yaml`,
        text: COLLECTION_SCHEMA,
      },
    ]);
    const replacedRes = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
        jsonBody({
          collectionId: "obj-schema-bom",
          collectionPath: COLLECTION,
          automationId: "notify-hook",
          stepOrdinal: 1,
          approvalDigest: bomDigest,
          deliveryId: createHash("sha256").update("replaced-col-delivery").digest("hex"),
          chainDepth: 0,
          evaluatedSafeHeaders: [
            { name: "X-Fixed", value: "literal-value" },
            { name: "X-Dynamic", value: "bom-v1" },
          ],
          evaluatedBody: JSON.stringify({ title: "Replaced" }),
          defaultContentType: "application/json",
        }),
      ),
    );
    expect(replacedRes.status).toBe(409);
    expect(await replacedRes.json()).toMatchObject({
      ok: false,
      error: "definition_not_synced",
      beforeSend: true,
    });
    expect(sent).toHaveLength(1);

    // Multibyte Unicode error reason must truncate by UTF-8 bytes <= 500 without exceeding headroom.
    const unicodeDelivery = createHash("sha256").update("unicode-error").digest("hex");
    storage.reserveWorkspaceHttpDispatch({
      workspaceId: WORKSPACE,
      ownerUserId: OWNER,
      deliveryId: unicodeDelivery,
      nowMs: 5_000,
    });
    storage.finalizeWorkspaceHttpDispatch({
      workspaceId: WORKSPACE,
      deliveryId: unicodeDelivery,
      status: "failed",
      httpStatus: 500,
      errorReason: "日".repeat(400),
      nowMs: 5_100,
    });
    const row = storage.db
      .prepare(
        "SELECT error_reason, storage_bytes FROM sync_relay_http_dispatches WHERE delivery_id = ?",
      )
      .get(unicodeDelivery) as { error_reason: string; storage_bytes: number };
    expect(Buffer.byteLength(row.error_reason, "utf8")).toBeLessThanOrEqual(500);
    expect(row.storage_bytes).toBeLessThanOrEqual(
      Buffer.byteLength(unicodeDelivery, "utf8") + 32 + 500,
    );
  });

  it("rechecks desktop sign-in inside automation-server/allow before committing an HTTP approval and blocks non-desktop callers", async () => {
    let desktopSignedIn = true;
    const allowSpy = vi.fn(
      async (
        _scope: { workspaceId: string; ownerUserId: string },
        _input: unknown,
        options?: { recheckDesktopHttpApproval?: () => Promise<void> },
      ) => {
        if (!options?.recheckDesktopHttpApproval) return "changed" as const;
        await options.recheckDesktopHttpApproval();
        return "confirmed" as const;
      },
    );
    const { handler } = await setup({
      resolveActor: async (req, workspaceId) => {
        const match = /^Bearer (user|phone):([^ ]+)$/u.exec(req.headers.get("authorization") ?? "");
        if (!match) throw new UnauthorizedError();
        return { userId: match[2]!, workspaceId };
      },
      resolvePhoneCapableAccountSession: async (req) => {
        const match = /^Bearer (user|phone):([^ ]+)$/u.exec(req.headers.get("authorization") ?? "");
        if (!match) throw new UnauthorizedError();
        if (match[1] === "user" && !desktopSignedIn) throw new UnauthorizedError();
        return {
          userId: match[2]!,
          sessionId: `${match[1]}:${match[2]!}`,
          expiresAtMs: Number.MAX_SAFE_INTEGER,
          clientKind: match[1] === "phone" ? "phone" : "desktop",
        };
      },
      serverRuns: () => ({
        list: async () => ({ runs: [], next: null }),
        get: async () => null,
        retry: async () => ({ status: "refused", reason: "none" }),
        undo: async () => ({ status: "refused", reason: "none" }),
        apply: async () => ({ status: "refused", reason: "none" }),
        restore: async () => ({
          undone: 0,
          left: 0,
          reverted: 0,
          missing: 0,
          keptFields: [],
          otherKept: 0,
          errorMessage: null,
        }),
        holds: () => [],
        allow: allowSpy,
      }),
    });

    const body = {
      automationId: "collection:obj-schema#notify",
      definitionHash: "a".repeat(16),
      step: "http:0",
      seq: 1,
    };

    const phoneAllow = await handler(
      new Request(`http://relay.test/sync/${WORKSPACE}/automation-server/allow`, {
        method: "POST",
        headers: {
          authorization: `Bearer phone:${OWNER}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
    expect(phoneAllow.status).toBe(200);
    expect(await phoneAllow.json()).toEqual({ ok: true, status: "changed" });

    const desktopAllow = await handler(
      request(OWNER, `/sync/${WORKSPACE}/automation-server/allow`, jsonBody(body)),
    );
    expect(desktopAllow.status).toBe(200);
    expect(await desktopAllow.json()).toEqual({ ok: true, status: "confirmed" });

    allowSpy.mockImplementationOnce(async (_scope, _input, options) => {
      desktopSignedIn = false;
      await options!.recheckDesktopHttpApproval!();
      return "confirmed";
    });
    const revokedAllow = await handler(
      request(OWNER, `/sync/${WORKSPACE}/automation-server/allow`, jsonBody(body)),
    );
    expect(revokedAllow.status).toBe(401);
  });

  it("fetches JSON with GET from the committed step, scrubs echoed secrets, fetches again for the same delivery, and refuses oversized answers and edited definitions", async () => {
    const fetchYaml = `version: 1
automations:
  - id: pull-stats
    name: Pull stats
    when: record-added
    do:
      - http: https://api.example.com/stats
        method: GET
        secret-headers:
          Authorization:
            secret: STATS_KEY
            prefix: 'Bearer '
        as: stats
      - add-record:
          Count: '=stats.count'
`;
    const parsed = parseAutomationsFile(fetchYaml);
    if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid") throw Error("bad yaml");
    const automation = parsed.entries[0].automation;
    const reads: SafeOutboundRequest[] = [];
    let answer: () => SafeOutboundResponse = () => ({
      status: 200,
      contentType: "application/json",
      contentEncoding: null,
      body: Buffer.from(
        JSON.stringify({ count: reads.length, echoed: reads.at(-1)?.headers.Authorization }),
      ),
    });
    const { storage, handler, sent } = await setup({
      readOutboundRequest: async (req) => {
        reads.push(req);
        return answer();
      },
    });
    await commitFiles(handler, [
      { objectId: "obj-schema", path: `${COLLECTION}/collection.yaml`, text: COLLECTION_SCHEMA },
      { objectId: "obj-auto", path: `${COLLECTION}/automations.yaml`, text: fetchYaml },
    ]);
    const secret = await handler(
      request(OWNER, `/sync/${WORKSPACE}/secrets/STATS_KEY`, {
        ...jsonBody({
          mode: "create",
          usage: "http-header",
          value: "phx_live_relay_secret",
          allowedHosts: ["api.example.com"],
        }),
        method: "PUT",
      }),
    );
    expect(secret.status).toBe(200);
    const digest = computeHttpStepApprovalDigest({
      collectionId: "obj-schema",
      collectionPath: COLLECTION,
      automationId: automation.id,
      step: automation.do[0] as AutomationHttpStep,
      secretBindings: secretBindingsIn(storage),
    })!;
    const approved = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/webhooks/http-approvals`,
        jsonBody({
          approvalDigest: digest,
          collectionId: "obj-schema",
          collectionPath: COLLECTION,
          automationId: "pull-stats",
          stepOrdinal: 0,
        }),
      ),
    );
    expect(approved.status).toBe(200);
    const dispatch = () =>
      handler(
        request(
          OWNER,
          `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
          jsonBody({
            collectionId: "obj-schema",
            collectionPath: COLLECTION,
            automationId: "pull-stats",
            stepOrdinal: 0,
            approvalDigest: digest,
            deliveryId: createHash("sha256").update("fetch-1").digest("hex"),
            chainDepth: 0,
            evaluatedSafeHeaders: [],
            evaluatedBody: null,
            defaultContentType: null,
          }),
        ),
      );

    const first = await dispatch();
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      ok: true,
      status: 200,
      response: { count: 1, echoed: "Bearer [redacted]" },
    });
    expect(reads[0]).toMatchObject({
      method: "GET",
      body: undefined,
      maxResponseBytes: 192 * 1024,
    });
    expect(reads[0]?.headers.Authorization).toBe("Bearer phx_live_relay_secret");
    expect(sent).toHaveLength(0);

    const again = await dispatch();
    expect(await again.json()).toMatchObject({ ok: true, response: { count: 2 } });

    answer = () => {
      throw new SafeOutboundError("response_too_large", "too large");
    };
    const oversized = (await (await dispatch()).json()) as { ok: boolean; reason: string };
    expect(oversized).toMatchObject({ ok: false, error: "response_too_large" });
    expect(oversized.reason).toContain("192 KiB");

    await commitFiles(handler, [
      {
        objectId: "obj-auto",
        path: `${COLLECTION}/automations.yaml`,
        text: fetchYaml.replace("/stats", "/everything"),
      },
    ]);
    const edited = await dispatch();
    expect(edited.status).toBe(409);
    expect(await edited.json()).toMatchObject({ ok: false, error: "definition_not_synced" });
    expect(reads).toHaveLength(3);
  });
});

// A share of a canvas leaves every list folder inside it out (ADR 0023), so an
// Edit recipient can't change the list's automations, and the relay's own
// check doesn't stop its webhooks. Any other Edit reach still stops them.
// The automation reach check reads which folders a canvas share leaves out
// from the owner's webhook listing, so it agrees.
describe("outbound webhooks from a list inside a canvas folder", () => {
  const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
  const LIST = `${CANVAS}/${COLLECTION}`;
  const PING_YAML = `version: 1
automations:
  - id: ping-hook
    name: Ping webhook
    when: record-added
    do:
      - http: https://hooks.example.com/ping
        body:
          title: '=record.Title'
`;

  async function canvasListWebhook(collectionPath = LIST) {
    const { storage, handler, sent } = await setup();
    await commitFiles(handler, [
      { objectId: "obj-layout", path: `${CANVAS}/canvas.dohc.json`, text: '{"widgets":[]}' },
      {
        objectId: "obj-schema",
        path: `${collectionPath}/collection.yaml`,
        text: COLLECTION_SCHEMA,
      },
      { objectId: "obj-auto", path: `${collectionPath}/automations.yaml`, text: PING_YAML },
    ]);
    const parsed = parseAutomationsFile(PING_YAML);
    if (parsed.status !== "read" || parsed.entries[0]?.status !== "valid") {
      throw new Error("Invalid test YAML");
    }
    const approval = {
      approvalDigest: computeHttpStepApprovalDigest({
        collectionId: "obj-schema",
        collectionPath,
        automationId: "ping-hook",
        step: parsed.entries[0].automation.do[0] as AutomationHttpStep,
        secretBindings: new Map(),
      })!,
      collectionId: "obj-schema",
      collectionPath,
      automationId: "ping-hook",
      stepOrdinal: 0,
    };
    const approved = await handler(
      request(OWNER, `/sync/${WORKSPACE}/webhooks/http-approvals`, jsonBody(approval)),
    );
    expect(approved.status, await approved.clone().text()).toBe(200);
    let deliveries = 0;
    const dispatch = async () => {
      const response = await handler(
        request(
          OWNER,
          `/sync/${WORKSPACE}/webhooks/outbound-dispatch`,
          jsonBody({
            ...approval,
            deliveryId: createHash("sha256").update(`delivery-${deliveries++}`).digest("hex"),
            chainDepth: 0,
            evaluatedSafeHeaders: [],
            evaluatedBody: JSON.stringify({ title: "Hello" }),
            defaultContentType: "application/json",
          }),
        ),
      );
      return { status: response.status, body: await response.json() };
    };
    expect(await dispatch()).toEqual({ status: 200, body: { ok: true, status: 200 } });
    // A Group grant on a channel, with its folder.
    const groupGrant = (paths: string[]) =>
      expect(
        storage.createShare({
          share: {
            shareId: "s-group",
            workspaceId: WORKSPACE,
            granterUserId: OWNER,
            selectorJson: JSON.stringify({
              kind: "group",
              channelWireId: "ch-room",
              paths,
              versionId: null,
            }),
            createdAtMs: 1,
          },
          grant: {
            grantId: "g-group",
            shareId: "s-group",
            principalKind: "user",
            principalUserId: "collab",
            principalEmail: null,
            access: "read-write",
            generation: 1,
            status: "active",
            createdAtMs: 1,
            revokedAtMs: null,
            parentGrantId: null,
          },
        }),
      ).toBe(true);
    return { storage, handler, sent, dispatch, groupGrant };
  }

  // The relay's own check stops a webhook with this reason, before the
  // automation reach check, which names the editor, runs.
  const stoppedByRelay = {
    status: 403,
    body: expect.objectContaining({
      ok: false,
      error: "reach_stopped",
      reason: "This Collection is not private.",
    }),
  };

  it("sends when the owner shares the canvas at Edit", async () => {
    const { handler, sent, dispatch } = await canvasListWebhook();
    await createShare(handler, OWNER, WORKSPACE, {
      recipientUserId: "editor-1",
      paths: [CANVAS],
      access: "edit",
    });
    expect(await dispatch()).toEqual({ status: 200, body: { ok: true, status: 200 } });
    expect(sent).toHaveLength(2);
  });

  it("reads the canvas list folders in process for the workspace's owner alone", async () => {
    const { storage, handler } = await canvasListWebhook();
    const read = (userId: string) => handler.readOwnerShares(userId, `/sync/${WORKSPACE}/webhooks`);
    expect(await read(OWNER)).toEqual({ status: 200, body: { canvasListFolders: [LIST] } });
    expect(await read("editor-1")).toMatchObject({ status: 404 });
    // Past the budget the field is left out rather than give part of them.
    const insert = storage.db.prepare(CANVAS_LIST_FOLDER_INSERT_SQL);
    storage.db.exec("BEGIN");
    for (let i = 1; i <= MAX_LISTED_CANVAS_LIST_FOLDERS; i++)
      insert.run(WORKSPACE, `${CANVAS}/List ${i}`);
    storage.db.exec("COMMIT");
    expect(await read(OWNER)).toEqual({ status: 200, body: {} });
  });

  it("stops when an Edit share of the list folder itself reaches it", async () => {
    for (const paths of [[LIST], [CANVAS, LIST]]) {
      const { handler, sent, dispatch } = await canvasListWebhook();
      await createShare(handler, OWNER, WORKSPACE, {
        recipientUserId: "editor-1",
        paths,
        access: "edit",
      });
      expect(await dispatch(), paths.join(", ")).toEqual(stoppedByRelay);
      expect(sent).toHaveLength(1);
    }
  });

  it("passes the relay's own check for a Group on the canvas, and stops for a Group on the list", async () => {
    const room = await canvasListWebhook();
    room.groupGrant([CANVAS]);
    // The owner's log names no such channel, so the automation reach check
    // counts no files for this Group, and the webhook sends.
    expect(await room.dispatch()).toEqual({ status: 200, body: { ok: true, status: 200 } });
    expect(room.sent).toHaveLength(2);

    const list = await canvasListWebhook();
    list.groupGrant([LIST]);
    expect(await list.dispatch()).toEqual(stoppedByRelay);
    expect(list.sent).toHaveLength(1);
  });

  it("stops a list outside the canvas that the same Edit share reaches", async () => {
    const { handler, sent, dispatch } = await canvasListWebhook(COLLECTION);
    await createShare(handler, OWNER, WORKSPACE, {
      recipientUserId: "editor-1",
      paths: [CANVAS, COLLECTION],
      access: "edit",
    });
    expect(await dispatch()).toEqual(stoppedByRelay);
    expect(sent).toHaveLength(1);
  });

  it("stops when a member of the home can edit it, as before", async () => {
    const { handler, sent, dispatch } = await canvasListWebhook();
    const invited = await handler(
      request(
        OWNER,
        `/sync/${WORKSPACE}/members/invites`,
        jsonBody({ email: "member@dohc.test", workspaceName: "Community" }),
      ),
    );
    expect(invited.status, await invited.clone().text()).toBe(200);
    const level = await handler(
      request(OWNER, `/sync/${WORKSPACE}/members/level`, jsonBody({ level: "edit" })),
    );
    expect(level.status, await level.clone().text()).toBe(200);
    expect(await dispatch()).toEqual(stoppedByRelay);
    expect(sent).toHaveLength(1);
  });
});
