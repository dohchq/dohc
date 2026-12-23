import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscussionActivityHub } from "./discussionActivity";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  json,
  jsonBody,
  moment,
  putBlob,
  request,
  sequenced,
  testHandler,
  testStorage,
} from "./testing";
import { holdLogReaders } from "./testing/logWakes";

afterEach(closeTestStorages);

const OWNER = "owner";
const WORKSPACE = "pull-guard";
const TEAM = "wire-team";
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const DATASET_REF = "D".repeat(43);

// A held name lookup: each call waits for the test to let it go.
function heldNames() {
  const waiting: Array<{ release: () => void }> = [];
  let entered: (() => void) | null = null;
  return {
    lookup: async (userId: string) => {
      if (waiting.length > 0) {
        const gate = waiting.shift()!;
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        gate.release = release;
        entered?.();
        await held;
      }
      return userId === OWNER ? "Kim" : "Ana";
    },
    /** Holds the next lookup; resolves once it is waiting, with its release. */
    hold() {
      const gate = { release: () => {} };
      waiting.push(gate);
      return new Promise<() => void>((resolve) => {
        entered = () => resolve(() => gate.release());
      });
    },
  };
}

// The owner's workspace: a canvas with a file, and its Room, Team, with a
// thread and a message. The owner shares the canvas with Ana.
async function seed(activity = new DiscussionActivityHub()) {
  const storage = (await testStorage()) as StorageContext;
  const names = heldNames();
  const h = testHandler(storage, {
    lookupUserDisplayName: names.lookup,
    discussionActivity: activity,
  });
  expect(
    (await h(request(OWNER, "/sync/workspaces", jsonBody({ workspaceId: WORKSPACE })))).status,
  ).toBe(200);
  await putBlob(h, OWNER, WORKSPACE, "Plan");
  await appendLog(
    h,
    OWNER,
    WORKSPACE,
    [moment(`${CANVAS}/plan.md`, "Plan", { originSeq: 0, objectId: "plan", recordedAtMs: 1 })],
    { originId: "device" },
  );
  await appendLog(
    h,
    OWNER,
    WORKSPACE,
    sequenced([
      chatChannelCreate(TEAM, { name: "Team", kind: "channel", type: "both", folderPath: CANVAS }),
      chatThreadCreate("t-team", TEAM),
      chatMessageAppend("m-team", "t-team", "the surprise is on Friday", {
        authorUserId: OWNER,
      }),
    ]),
    { originId: "chat-device" },
  );
  const shared = await h(
    request(
      OWNER,
      `/sync/${WORKSPACE}/canvas-shares`,
      jsonBody({
        canvasFolder: CANVAS,
        channelWireId: TEAM,
        recipientEmail: "ana@dohc.test",
        subjectName: "Print fair",
        access: "comment",
        lists: [],
      }),
    ),
  );
  expect(shared.status, await shared.clone().text()).toBe(200);
  const ids = (await json(shared)) as { shareId: string; grantId: string; roomShareId: string };
  expect((await h(request("ana", "/sync/shares"))).status).toBe(200);
  const shareId = ids.roomShareId;
  expect((await h(request("ana", `/sync/shares/${shareId}/access`))).status).toBe(200);
  // The owner changes what the canvas share allows, and with it the Room's level.
  const retune = async (access: "view" | "comment") => {
    const response = await h(
      request(
        OWNER,
        `/sync/shares/${ids.shareId}/grants/${ids.grantId}/retune`,
        jsonBody({ workspaceId: WORKSPACE, access }),
      ),
    );
    expect(response.status, await response.clone().text()).toBe(200);
  };
  const revoke = async () => {
    const response = await h(
      request(OWNER, `/sync/shares/${ids.shareId}/revoke`, { method: "POST" }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
  };
  const pull = (query = "since=0") => h(request("ana", `/sync/shares/${shareId}/log?${query}`));
  return { storage, h, names, shareId, retune, revoke, pull };
}

describe("a recipient's push", () => {
  it("wakes every held log reader when it lands, and none on its replay", async () => {
    const activity = new DiscussionActivityHub();
    const s = await seed(activity);
    const push = () =>
      s.h(
        request(
          "ana",
          `/sync/shares/${s.shareId}/log`,
          jsonBody({
            originId: "ana-device",
            ops: sequenced([chatMessageAppend("m-ana", "t-team", "hi", { authorUserId: "ana" })]),
          }),
        ),
      );
    const pushed = holdLogReaders(activity, WORKSPACE);
    const response = await push();
    expect(response.status, await response.clone().text()).toBe(200);
    await pushed.expectAllAnswered();

    const replayed = holdLogReaders(activity, WORKSPACE);
    expect(await json(await push())).toMatchObject({ inserted: 0 });
    await replayed.expectNoneAnswered();
  });
});

describe("a recipient's raw pull answered across a change", () => {
  it("ends a held pull when the owner changes the share's level", async () => {
    const activity = new DiscussionActivityHub();
    const s = await seed(activity);
    const first = await json(await s.pull());
    const held = s.pull(`since=${first.nextCursor as string}&hold=30000`);
    await vi.waitFor(() => expect(activity.stats().waiters).toBe(1));
    // Only the level change's wake ends the hold: nothing else is written.
    await s.retune("view");
    const response = await held;
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await json(response)).toMatchObject({ ops: [], levelChanged: true });
  });

  it("rebuilds the answer when a level change lands during a dataset proof", async () => {
    const s = await seed();
    const registered = await s.h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/log`,
        jsonBody({
          originId: "reference-probe",
          ops: [],
          workReferences: [
            {
              reference: DATASET_REF,
              target: {
                kind: "transactionalCollection",
                datasetId: "00000000-0000-4000-8000-000000000001",
                tableId: "00000000-0000-4000-8000-000000000002",
              },
              createdAtMs: 1,
            },
          ],
        }),
      ),
    );
    expect(registered.status, await registered.clone().text()).toBe(200);
    let proofs = 0;
    let release!: () => void, entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const suspended = new Promise<void>((resolve) => {
      entered = resolve;
    });
    s.storage.workReferenceDatasetAccess = async () => {
      if (++proofs === 1) {
        entered();
        await waiting;
      }
      return () => true;
    };
    const reading = s.pull();
    await suspended;
    await s.retune("view");
    release();
    const response = await reading;
    expect(response.status, await response.clone().text()).toBe(200);
    // The answer was assembled again at the new level, so its cursor still holds.
    expect(proofs).toBe(2);
    const body = await json(response);
    const next = await json(await s.pull(`since=${body.nextCursor as string}`));
    expect(next).toMatchObject({ ops: [] });
    expect(next).not.toHaveProperty("levelChanged");
  });

  it("answers busy when the rerun is stale too, and not-found when access ends", async () => {
    const s = await seed();
    const first = s.names.hold();
    const reading = s.pull();
    const releaseFirst = await first;
    await s.retune("view");
    const second = s.names.hold();
    releaseFirst();
    // The rerun's own lookup is held while the level changes back.
    const releaseSecond = await second;
    await s.retune("comment");
    releaseSecond();
    const busy = await reading;
    expect(busy.status, await busy.clone().text()).toBe(503);
    expect(await json(busy)).toMatchObject({ code: "server_busy" });
    const clean = await s.pull();
    expect(clean.status).toBe(200);
    expect(JSON.stringify(await json(clean))).toContain("the surprise");

    const held = s.names.hold();
    const revoked = s.pull();
    const release = await held;
    await s.revoke();
    release();
    expect((await revoked).status).toBe(404);
  });
});
