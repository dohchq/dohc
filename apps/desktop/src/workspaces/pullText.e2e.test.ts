import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as outside from "./outsideWriteCopies";
import {
  engine,
  pullCaptured,
  pushUntilDrained,
  twoDevices,
  writeAndCapture,
  type Device,
} from "./twoDaemonSync.fixture";
import { readLocalStateFrom } from "./workspaceLocalState";

function pull({ daemon }: Device) {
  readLocalStateFrom(daemon.sessions);
  return pullCaptured(daemon.relay, daemon.capture);
}
afterEach(() => {
  vi.restoreAllMocks();
  readLocalStateFrom(null);
});

describe.skipIf(engine.missing)("a save after the desktop checks History", () => {
  it("recognizes an untouched file after an in-app rename", async () => {
    await twoDevices({
      seed: (here) => writeAndCapture(here.daemon, here.root, "start.txt", "original"),
      work: async (here, there) => {
        await pull(there);
        const finish = await there.daemon.capture.beginFileRename("start.txt", "edited.txt");
        await rename(join(there.root, "start.txt"), join(there.root, "edited.txt"));
        await finish(true);
        await there.daemon.reconcileCapture();
        await there.daemon.capture.flush();
        await pushUntilDrained(there.daemon.relay);
        await pull(here);
        expect(await readFile(join(here.root, "edited.txt"), "utf8")).toBe("original");
        await writeAndCapture(here.daemon, here.root, "edited.txt", "new");
        await pushUntilDrained(here.daemon.relay);
        await pull(there);
        expect(await readFile(join(there.root, "edited.txt"), "utf8")).toBe("new");
        expect((await there.daemon.capture.listKeptCopies()).keptCopies).toEqual([]);
      },
    });
  }, 60000);
  it("keeps an unrecorded text save private when another edit lands during a pull", async () => {
    const path = "essay.txt";
    const create = outside.outsideWriteCopies;
    let save: (() => Promise<void>) | undefined;
    vi.spyOn(outside, "outsideWriteCopies").mockImplementation((workspace) => {
      const copies = create(workspace);
      const check = copies.beforeWrite;
      copies.beforeWrite = async (...args) => {
        if (args[0] !== path || !save) return check(...args);
        const act = save;
        save = undefined;
        await writeFile(join(workspace.rootPath, path), "first draft");
        const result = await check(...args);
        await act();
        return result;
      };
      return copies;
    });
    await twoDevices({
      seed: (here) => writeAndCapture(here.daemon, here.root, path, "base"),
      work: async (here, there) => {
        await pull(there);
        await writeAndCapture(here.daemon, here.root, path, "incoming");
        await pushUntilDrained(here.daemon.relay);
        const file = join(there.root, path);
        save = () => writeFile(file, "last draft");
        await pull(there);
        expect(save).toBeUndefined();
        await there.reopen();
        await pull(there);
        expect(await readFile(file, "utf8")).toBe("incoming");
        const copies = await there.daemon.capture.listKeptCopies();
        expect(copies.outsideWriteCopies).toEqual([]);
        expect(copies.keptCopies.map((row) => row.path)).toEqual([path]);
        const result = await there.daemon.capture.saveKeptCopy(copies.keptCopies[0]!.id);
        if (result.status !== "saved") throw new Error(result.status);
        expect(await readFile(join(there.root, result.path), "utf8")).toBe("last draft");
      },
    });
  }, 60000);
});
