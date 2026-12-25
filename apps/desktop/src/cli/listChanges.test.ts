import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import { expect, it } from "vitest";
import { mockLiveSessions } from "../testing/liveEngineSessions";
import { sharedViewHistory } from "../workspaces/sharedViewHistory";
import { createTestScratch } from "../workspaces/testTemp";
import { createCaptureLiveStores } from "../workspaces/workspaceEngineCaptureLiveStore";
import { listChanges } from "./listChanges";

const workspaceId = "workspace";

async function home() {
  let clock = 1;
  const { store } = createCaptureLiveStores(
    { workspaceId, rootPath: await createTestScratch("list-changes-"), attachmentId: Symbol() },
    mockLiveSessions(new VersionedLoopbackEngine(), undefined, undefined, (request) => {
      if (request.method === "versionedText.write")
        (request.params as Record<string, unknown>).nowMs = clock;
    }),
  );
  await store.ensureMainVersion({ workspaceId });
  let written = 0;
  /** Writes `count` changes to one file at one time, and returns their ids, newest first. */
  const write = async (count: number, atMs: number, path = "notes.md") => {
    clock = atMs;
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      written += 1;
      const momentId = `change-${written}`;
      await store.writeTextFile({
        workspaceId,
        versionId: "main",
        path,
        text: `Text ${written}`,
        momentId,
        metadata: { origin: "api" },
      });
      ids.unshift(momentId);
    }
    return ids;
  };
  const history = sharedViewHistory(store, workspaceId);
  const read = (input: Partial<Parameters<typeof listChanges>[1]> = {}) =>
    listChanges(history, {
      workspaceId,
      limit: 500,
      admitted: (path) => !path.startsWith("hidden/"),
      ...input,
    });
  const list = async (input: Parameters<typeof read>[0] = {}) => {
    const answer = await read(input);
    if ("status" in answer) throw new Error(answer.status);
    return { ids: answer.changes.map(({ id }) => id), more: answer.more };
  };
  return { store, write, read, list };
}

it("lists every change across answers, also when they share one time", async () => {
  const { write, list } = await home();
  const ids = await write(1_100, 10);
  const first = await list();
  expect(first).toEqual({ ids: ids.slice(0, 500), more: true });
  const second = await list({ before: first.ids.at(-1)! });
  expect(second).toEqual({ ids: ids.slice(500, 1_000), more: true });
  expect(await list({ before: second.ids.at(-1)! })).toEqual({
    ids: ids.slice(1_000),
    more: false,
  });
});

it("finds a change behind thousands that can't be listed", async () => {
  const { write, list } = await home();
  const ids = await write(1, 10);
  await write(2_100, 20, "hidden/log.md");
  expect(await list()).toEqual({ ids, more: false });
});

it("answers the same for every change it can't continue from", async () => {
  const { store, write, read } = await home();
  const [hidden] = await write(1, 10, "hidden/log.md");
  const [other] = await write(1, 10, "other.md");
  const [note] = await write(1, 10);
  const { objectId } = (await store.getMoment({ workspaceId, momentId: note! }))!;
  const unavailable = { status: "before-unavailable" };
  expect(await read({ before: "missing" })).toEqual(unavailable);
  expect(await read({ before: hidden! })).toEqual(unavailable);
  expect(await read({ before: other!, objectId })).toEqual(unavailable);
  expect(await read({ before: note!, objectId })).toEqual({ changes: [], more: false });

  const draft = await store.createNamedVersion({
    workspaceId,
    name: "Draft",
    fromVersionId: "main",
  });
  await store.setActiveVersion({ workspaceId, versionId: draft.id });
  expect(await read({ before: note! })).toEqual(unavailable);
});
