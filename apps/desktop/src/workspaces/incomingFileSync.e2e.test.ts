import { createHash } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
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
import { waitForCapturedContents } from "./waitForPathMoments";
import { readLocalStateFrom } from "./workspaceLocalState";

const path = "photo.png";
const picture = (last: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, last]);
const base = picture(1);
const local = picture(3);
const staging = (name: string) =>
  `.dohc-write-${createHash("sha256").update(name).digest("hex").slice(0, 16)}.tmp`;

function pull({ daemon }: Device) {
  readLocalStateFrom(daemon.sessions);
  return pullCaptured(daemon.relay, daemon.capture);
}

afterEach(() => {
  vi.restoreAllMocks();
  readLocalStateFrom(null);
});

describe.skipIf(engine.missing)("saves during an incoming file change", () => {
  const seed = (here: Device) => writeAndCapture(here.daemon, here.root, path, base);

  it("captures a file recreated after finding the incoming delete already satisfied", async () => {
    // Complete a save after the receiver has confirmed the file is absent,
    // before the pull can remove anything at that path.
    const create = outside.outsideWriteCopies;
    vi.spyOn(outside, "outsideWriteCopies").mockImplementation((workspace) => {
      const copies = create(workspace);
      const check = copies.beforeWrite;
      copies.beforeWrite = async (...args) => {
        if (args[0] !== path || args[1] !== null) return check(...args);
        const file = join(workspace.rootPath, path);
        await unlink(file);
        const result = await check(...args);
        expect(result).toMatchObject({ kept: false, useHead: true, diskSha256: null });
        await writeFile(file, local, { flag: "wx" });
        return result;
      };
      return copies;
    });
    await twoDevices({
      seed,
      work: async (here, there) => {
        await pull(there);
        const file = join(there.root, path);
        expect(await readFile(file)).toEqual(base);
        const temp = join(there.root, staging(path));
        const unrelated = join(there.root, staging("other.png"));
        await writeFile(temp, "interrupted");
        await writeFile(unrelated, "unrelated");
        await unlink(join(here.root, path));
        await here.daemon.reconcileCapture();
        await here.daemon.capture.flush();
        expect((await pushUntilDrained(here.daemon.relay)).pushed).toBeGreaterThan(0);
        await pull(there);
        expect(await readFile(file)).toEqual(local);
        await expect(readFile(temp)).rejects.toMatchObject({ code: "ENOENT" });
        expect(await readFile(unrelated, "utf8")).toBe("unrelated");
        await waitForCapturedContents(there.daemon.capture, path, local, 3);
        await there.reopen();
        expect(await readFile(file)).toEqual(local);
        expect((await pushUntilDrained(there.daemon.relay)).pushed).toBeGreaterThan(0);
        await pull(here);
        expect(await readFile(join(here.root, path))).toEqual(local);
      },
    });
  }, 60_000);
});
