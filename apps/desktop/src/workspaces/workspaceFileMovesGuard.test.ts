import { mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import { createMoveAcceptedEditsGuard } from "./moveAcceptedEditsGuard";
import { createTestScratch } from "./testTemp";
import { withExclusiveWorkspaceOperation } from "./workspaceAssets";
import { LiveFolderError, LivePageOwnedError } from "./workspaceEngineCapture";
import { moveWorkspacePathByHand, prepareMoveWorkspacePathAs } from "./workspaceFileMoves";

const person = { kind: "human" as const, humanId: "local:installation" };

async function workspace(files: string[]) {
  const rootPath = await createTestScratch("move-guard");
  for (const file of files) {
    await mkdir(dirname(join(rootPath, file)), { recursive: true });
    await writeFile(join(rootPath, file), "body\n");
  }
  const order: string[] = [];
  const gate = deferred();
  const beforeMove = vi.fn(async (storedSpelling: () => Promise<string>) => {
    order.push(`before ${await storedSpelling()}`);
    await gate.promise;
    order.push("released");
  });
  // The capture stops each move as it starts: these tests only check what ran first.
  const capture = {
    changePathsAs: vi.fn(async () => {
      order.push("capture");
      throw new Error("stopped at capture");
    }),
    beginFileRename: vi.fn(async () => {
      order.push("capture");
      throw new Error("stopped at capture");
    }),
  };
  const operation = {
    workspace: { workspaceId: "workspace", rootPath, attachmentId: Symbol("attachment") },
    state: undefined,
    signal: new AbortController().signal,
    assertCurrent() {},
  };
  const lockIsFree = () =>
    withExclusiveWorkspaceOperation(rootPath, async () => {
      order.push("lock free");
    });
  return { rootPath, order, gate, beforeMove, capture, operation, lockIsFree };
}

type MoveFixture = Awaited<ReturnType<typeof workspace>>;
const base = (f: MoveFixture) => ({
  capture: f.capture,
  requestId: "request",
  trashItem: async () => undefined,
  markDeleted: () => undefined,
});

it("the app move of a folder waits for the guard before the lock and the capture", async () => {
  const f = await workspace(["Notes/Page.md"]);
  const moving = moveWorkspacePathByHand(
    f.operation,
    { fromPath: "Notes", toPath: "Archive" },
    person,
    { ...base(f), beforeMove: f.beforeMove },
  ).catch(() => undefined);
  await vi.waitFor(() => expect(f.order).toContain("before Notes"));
  await f.lockIsFree();
  f.gate.resolve();
  await moving;
  expect(f.order).toEqual(["before Notes", "lock free", "released", "capture"]);
});

it("an agent move of a folder or page live here catches nothing up and is refused; other moves still catch up", async () => {
  const folderRefusal = new LiveFolderError("refused for a page live here");
  const pageRefusal = new LivePageOwnedError("refused for a page this computer owns live");
  for (const { from, to, check, folder } of [
    { from: "Notes", to: "Archive", check: folderRefusal, folder: true },
    { from: "Notes", to: "Archive", check: null, folder: true },
    { from: "Notes", to: "Archive", check: new Error("engine read failed"), folder: true },
    { from: "Notes/Page.md", to: "Notes/Renamed.md", check: pageRefusal, folder: false },
    { from: "Notes/Page.md", to: "Notes/Renamed.md", check: null, folder: false },
  ]) {
    const f = await workspace(["Notes/Page.md"]);
    const checkFolderMove = vi.fn(async () => {
      if (check && folder) throw check;
    });
    const checkPageMove = vi.fn(async () => {
      if (check && !folder) throw check;
    });
    const ownerCatchUp = vi.fn(async () => true);
    const guard = createMoveAcceptedEditsGuard({
      liveDocuments: () => [{ path: "Notes/Page.md", objectId: "page" }],
      offline: () => false,
      ownerCatchUp,
      relayCatchUp: async () => undefined,
    });
    Object.assign(f.capture, { checkFolderMove, checkPageMove });
    const outcome = await prepareMoveWorkspacePathAs(
      f.operation,
      { fromPath: from, toPath: to },
      { kind: "agent", agentId: "dohc-mcp", onBehalfOf: person.humanId },
      {
        ...base(f),
        beforeMove: (storedSpelling) => guard.beforeMove("workspace", storedSpelling),
      },
    )
      .then((finish) => finish())
      .catch((error: unknown) => error);
    expect(checkFolderMove.mock.calls).toEqual(folder ? [[from]] : []);
    expect(checkPageMove.mock.calls).toEqual(folder ? [] : [[from]]);
    const refusal = folder ? folderRefusal : pageRefusal,
      refused = check === refusal;
    expect(ownerCatchUp.mock.calls).toEqual(
      refused ? [] : [["workspace", ["page"], expect.any(AbortSignal)]],
    );
    expect(f.order).toEqual(refused ? [] : ["capture"]);
    if (refused) expect(outcome).toEqual({ ok: false, path: from, reason: refusal.message });
    else expect(outcome).not.toBe(refusal);
    const captured = [
      ...f.capture.changePathsAs.mock.invocationCallOrder,
      ...f.capture.beginFileRename.mock.invocationCallOrder,
    ];
    if (!refused) expect(ownerCatchUp.mock.invocationCallOrder[0]).toBeLessThan(captured[0]!);
    expect(existsSync(join(f.rootPath, "Notes/Page.md"))).toBe(true);
  }
});
