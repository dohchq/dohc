import { describe, expect, it } from "vitest";
import { appOperations } from "./phoneApps";
import { A, ACTION, answerLaunch, B, GRANT, HANDOFF, signedIn, TOKEN, version } from "./testApps";
import { testServer } from "./testServer";

const signal = new AbortController().signal;
function setup() {
  const server = testServer();
  return { server, ops: appOperations(signedIn(server).client, "ws-1", signal) };
}

describe("the phone's app operations", () => {
  it("reads how a newer copy's permissions differ from the approved copy's, by the server's comparison", async () => {
    const { server, ops } = setup();
    const review = {
      ...version(B, false, "events/signup", "owner"),
      revocable: false,
      createdAtMs: 1_700_000_000_000,
      publishedByAgent: null,
      capabilities: [],
      sources: [],
      approval: null,
    };
    const answer = (capabilityChange: unknown) =>
      server.on("POST", "/sync/ws-1/ops/appReview", {
        status: 200,
        body: { ok: true, result: { ...review, capabilityChange } },
      });
    const unchanged = {
      previousPublicationId: A,
      unchanged: true,
      addedDatasetIds: [],
      changedDatasetIds: [],
      addedOperationNames: {},
    };
    answer(unchanged);
    expect((await ops.review(B)).capabilityChange).toEqual(unchanged);
    const widened = {
      previousPublicationId: A,
      unchanged: false,
      addedDatasetIds: ["waitlist-id"],
      changedDatasetIds: ["registrations-id"],
      addedOperationNames: {
        "waitlist-id": ["waitlist.list"],
        "registrations-id": ["registrations.remove"],
      },
    };
    answer(widened);
    expect((await ops.review(B)).capabilityChange).toEqual(widened);
    answer(undefined);
    expect((await ops.review(B)).capabilityChange).toBeNull();
    // A comparison the phone can't read is never shown, so no update reads as unchanged by mistake.
    for (const broken of [
      null,
      { ...unchanged, previousPublicationId: "a" },
      { ...unchanged, unchanged: "yes" },
      { ...unchanged, addedDatasetIds: [""] },
      { ...unchanged, changedDatasetIds: "registrations-id" },
      { ...unchanged, addedOperationNames: [] },
      { ...unchanged, addedOperationNames: { "registrations-id": "registrations.remove" } },
      { ...unchanged, addedOperationNames: { "registrations-id": [3] } },
    ]) {
      answer(broken);
      await expect(ops.review(B), JSON.stringify(broken)).rejects.toMatchObject({
        problem: "invalid",
      });
    }

    const previous = [{ publicationId: A, sourceRevision: "1".repeat(64), approvedAtMs: 2000 }];
    server.on("POST", "/sync/ws-1/ops/appReview", {
      status: 200,
      body: { ok: true, result: { ...review, previousVersions: previous } },
    });
    expect((await ops.review(B)).previousVersions).toEqual(previous);

    server.on("POST", "/sync/ws-1/ops/appReview", {
      status: 200,
      body: {
        ok: true,
        result: { ...review, restorable: true, expectedApprovedPublicationId: A },
      },
    });
    expect(await ops.review(B)).toMatchObject({
      restorable: true,
      expectedApprovedPublicationId: A,
      previousVersions: [],
    });

    for (const bad of [
      { restorable: "yes" },
      { restorable: true },
      { restorable: true, expectedApprovedPublicationId: "bad" },
      {
        previousVersions: [{ publicationId: "bad", sourceRevision: "1", approvedAtMs: 1 }],
      },
    ]) {
      server.on("POST", "/sync/ws-1/ops/appReview", {
        status: 200,
        body: { ok: true, result: { ...review, ...bad } },
      });
      await expect(ops.review(B)).rejects.toMatchObject({ problem: "invalid" });
    }

    let approvedBody: unknown;
    server.on("POST", "/sync/ws-1/ops/appApprove", (req) => {
      approvedBody = req.body;
      return {
        status: 200,
        body: {
          ok: true,
          result: { approvalId: "f".repeat(32), authorityRevision: 1, approvedAtMs: 1 },
        },
      };
    });
    await ops.approve({
      publicationId: A,
      authorityRevision: 1,
      restorable: true,
      expectedApprovedPublicationId: null,
    });
    expect(approvedBody).toEqual({
      publicationId: A,
      authorityRevision: 1,
      expectedApprovedPublicationId: null,
    });
  });
});

describe("a launch", () => {
  it("sends share-web the grant alone, with no token, cookie or Origin", async () => {
    const { server, ops } = setup();
    answerLaunch(server);
    expect(await ops.launch(server.fetch, version(A, true), signal)).toEqual({
      action: ACTION,
      handoff: HANDOFF,
    });
    const [grant, launch] = server.calls;
    expect(grant!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(grant!.body).toEqual({ publicationId: A, authorityRevision: 1 });
    expect(launch!.path).toBe("/api/apps/phone-launch");
    expect(launch!.body).toEqual({ grant: GRANT, workspaceId: "ws-1", publicationId: A });
    expect(Object.keys(launch!.headers).sort()).toEqual(["accept", "content-type"]);
    expect(JSON.stringify([launch!.path, launch!.headers, launch!.body])).not.toContain(TOKEN);
  });
});
